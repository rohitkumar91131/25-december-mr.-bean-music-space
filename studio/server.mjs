import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(REPO_DIR, "occasions.json");
const PORT = Number(process.env.PORT) || 4102;
const AUDIO_RE = /\.mp3$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IGNORED_DIRS = new Set([".git", "studio", "node_modules"]);
const MAX_TRACK_BYTES = 98 * 1024 * 1024; // GitHub rejects >100 MB files

function slugify(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function safeFolderName(value) {
  const cleaned = String(value || "").trim().replace(/[\\/\0:*?"<>|]/g, "");
  if (!cleaned || cleaned === "." || cleaned === ".." || IGNORED_DIRS.has(cleaned.toLowerCase())) {
    throw new Error("Invalid folder name");
  }
  return cleaned;
}

function safeFileName(value) {
  const base = path.basename(String(value || "").trim()).replace(/[\0\\/:*?"<>|]/g, "_");
  if (!base || base === "." || base === "..") throw new Error("Invalid file name");
  return base;
}

function resolveInsideRepo(...segments) {
  const full = path.resolve(REPO_DIR, ...segments);
  if (full !== REPO_DIR && !full.startsWith(REPO_DIR + path.sep)) {
    throw new Error("Path escapes repository");
  }
  return full;
}

async function scanFolderTracks(folderName) {
  let entries = [];
  try {
    entries = await readdir(resolveInsideRepo(folderName), { withFileTypes: true });
  } catch {
    return [];
  }
  const tracks = [];
  for (const entry of entries) {
    if (!entry.isFile() || !AUDIO_RE.test(entry.name)) continue;
    try {
      const info = await stat(resolveInsideRepo(folderName, entry.name));
      tracks.push({ name: entry.name, size: info.size });
    } catch {}
  }
  tracks.sort((a, b) => a.name.localeCompare(b.name));
  return tracks;
}

async function readManifest() {
  try {
    const raw = await readFile(MANIFEST_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.occasions)) return parsed;
  } catch {}
  return { version: 1, updatedAt: new Date().toISOString(), occasions: [] };
}

async function writeManifest(manifest) {
  const next = {
    version: 1,
    updatedAt: new Date().toISOString(),
    occasions: manifest.occasions,
  };
  await writeFile(MANIFEST_PATH, JSON.stringify(next, null, 2) + "\n", "utf8");
  return next;
}

async function hydrateOccasions() {
  const manifest = await readManifest();
  const occasions = [];
  for (const item of manifest.occasions) {
    const tracks = await scanFolderTracks(item.folder);
    occasions.push({
      id: item.id,
      name: item.name || item.id,
      folder: item.folder,
      startDate: item.startDate,
      endDate: item.endDate || item.startDate,
      repeatYearly: Boolean(item.repeatYearly),
      tracks,
    });
  }
  return occasions;
}

async function syncTracksToManifest(manifest) {
  for (const item of manifest.occasions) {
    const tracks = await scanFolderTracks(item.folder);
    item.tracks = tracks.map(t => t.name);
  }
  return writeManifest(manifest);
}

async function gitInfo() {
  try {
    const [{ stdout: status }, { stdout: remote }, { stdout: branch }] = await Promise.all([
      execFileAsync("git", ["status", "--short"], { cwd: REPO_DIR }),
      execFileAsync("git", ["remote", "get-url", "origin"], { cwd: REPO_DIR }).catch(() => ({ stdout: "" })),
      execFileAsync("git", ["branch", "--show-current"], { cwd: REPO_DIR }).catch(() => ({ stdout: "main" })),
    ]);
    return { branch: branch.trim() || "main", remote: remote.trim(), changes: status.split(/\r?\n/).filter(Boolean) };
  } catch (error) {
    return { branch: "main", remote: "", changes: [], error: error.message };
  }
}

async function readJsonBody(req, limitBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) throw Object.assign(new Error("Request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
    const pathname = decodeURIComponent(url.pathname);

    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = await readFile(path.join(__dirname, "index.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && pathname === "/api/state") {
      const [occasions, git] = await Promise.all([hydrateOccasions(), gitInfo()]);
      return sendJson(res, 200, { repoDir: REPO_DIR, maxTrackBytes: MAX_TRACK_BYTES, occasions, git });
    }

    if (req.method === "GET" && pathname.startsWith("/audio/")) {
      const rel = pathname.slice("/audio/".length);
      const full = resolveInsideRepo(rel);
      if (!AUDIO_RE.test(full)) return sendJson(res, 403, { error: "Only MP3 preview supported" });
      const info = await stat(full);
      const range = req.headers.range;
      if (range) {
        const match = /bytes=(\d+)-(\d*)/.exec(range);
        const start = match ? Number(match[1]) : 0;
        const end = match && match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${info.size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": end - start + 1,
          "Content-Type": "audio/mpeg",
        });
        createReadStream(full, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { "Content-Length": info.size, "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes" });
        createReadStream(full).pipe(res);
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/occasions") {
      const body = await readJsonBody(req);
      const name = String(body.name || "").trim();
      const id = slugify(body.id || name);
      if (!name || !id) return sendJson(res, 400, { error: "Occasion name is required" });
      const folder = safeFolderName(body.folder || id);
      const startDate = String(body.startDate || "").trim();
      const endDate = String(body.endDate || startDate).trim();
      if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate)) {
        return sendJson(res, 400, { error: "Start and end dates must use YYYY-MM-DD" });
      }
      if (!body.repeatYearly && endDate < startDate) {
        return sendJson(res, 400, { error: "End date must be on or after start date" });
      }
      await mkdir(resolveInsideRepo(folder), { recursive: true });
      const manifest = await readManifest();
      const existingIndex = manifest.occasions.findIndex(item => item.id === id || item.id === body.previousId);
      const tracks = (await scanFolderTracks(folder)).map(t => t.name);
      const nextItem = { id, name, folder, startDate, endDate, repeatYearly: Boolean(body.repeatYearly), tracks };
      if (existingIndex >= 0) manifest.occasions[existingIndex] = nextItem;
      else manifest.occasions.push(nextItem);
      await writeManifest(manifest);
      const [occasions, git] = await Promise.all([hydrateOccasions(), gitInfo()]);
      return sendJson(res, 200, { occasion: occasions.find(o => o.id === id), occasions, git });
    }

    const occMatch = pathname.match(/^\/api\/occasions\/([^/]+)$/);
    if (req.method === "DELETE" && occMatch) {
      const id = occMatch[1];
      const deleteFolder = url.searchParams.get("deleteFolder") === "1";
      const manifest = await readManifest();
      const item = manifest.occasions.find(o => o.id === id);
      if (!item) return sendJson(res, 404, { error: "Occasion not found" });
      manifest.occasions = manifest.occasions.filter(o => o.id !== id);
      await writeManifest(manifest);
      if (deleteFolder && item.folder && !IGNORED_DIRS.has(item.folder.toLowerCase())) {
        await rm(resolveInsideRepo(item.folder), { recursive: true, force: true });
      }
      const [occasions, git] = await Promise.all([hydrateOccasions(), gitInfo()]);
      return sendJson(res, 200, { occasions, git });
    }

    const trackMatch = pathname.match(/^\/api\/occasions\/([^/]+)\/track$/);
    if (trackMatch && req.method === "POST") {
      const id = trackMatch[1];
      const filename = safeFileName(url.searchParams.get("filename") || "");
      if (!AUDIO_RE.test(filename)) return sendJson(res, 400, { error: "Only .mp3 files are supported by the Mr. Bean player" });
      const manifest = await readManifest();
      const item = manifest.occasions.find(o => o.id === id);
      if (!item) return sendJson(res, 404, { error: "Save the occasion first before uploading music" });
      await mkdir(resolveInsideRepo(item.folder), { recursive: true });
      const targetPath = resolveInsideRepo(item.folder, filename);
      const tmpPath = `${targetPath}.${Date.now()}.tmp`;
      let written = 0;
      const out = createWriteStream(tmpPath);
      try {
        for await (const chunk of req) {
          written += chunk.length;
          if (written > MAX_TRACK_BYTES) {
            throw Object.assign(new Error("File exceeds 98 MB (GitHub rejects files over 100 MB)"), { status: 413 });
          }
          if (!out.write(chunk)) await new Promise(r => out.once("drain", r));
        }
        await new Promise((resolve, reject) => out.end(err => (err ? reject(err) : resolve())));
        if (!written) throw Object.assign(new Error("Empty file"), { status: 400 });
        await rename(tmpPath, targetPath);
      } catch (err) {
        out.destroy();
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
      await syncTracksToManifest(manifest);
      const [occasions, git] = await Promise.all([hydrateOccasions(), gitInfo()]);
      return sendJson(res, 200, { filename, size: written, occasion: occasions.find(o => o.id === id), occasions, git });
    }

    if (trackMatch && req.method === "PATCH") {
      const id = trackMatch[1];
      const body = await readJsonBody(req);
      const from = safeFileName(body.from || "");
      let to = safeFileName(body.to || "");
      if (!AUDIO_RE.test(to)) to += ".mp3";
      const manifest = await readManifest();
      const item = manifest.occasions.find(o => o.id === id);
      if (!item) return sendJson(res, 404, { error: "Occasion not found" });
      await rename(resolveInsideRepo(item.folder, from), resolveInsideRepo(item.folder, to));
      await syncTracksToManifest(manifest);
      const [occasions, git] = await Promise.all([hydrateOccasions(), gitInfo()]);
      return sendJson(res, 200, { occasion: occasions.find(o => o.id === id), occasions, git });
    }

    if (trackMatch && req.method === "DELETE") {
      const id = trackMatch[1];
      const filename = safeFileName(url.searchParams.get("filename") || "");
      const manifest = await readManifest();
      const item = manifest.occasions.find(o => o.id === id);
      if (!item) return sendJson(res, 404, { error: "Occasion not found" });
      await rm(resolveInsideRepo(item.folder, filename), { force: true });
      await syncTracksToManifest(manifest);
      const [occasions, git] = await Promise.all([hydrateOccasions(), gitInfo()]);
      return sendJson(res, 200, { occasion: occasions.find(o => o.id === id), occasions, git });
    }

    if (req.method === "POST" && pathname === "/api/git/push") {
      const body = await readJsonBody(req);
      const message = String(body.message || "Update occasion music via Music Studio").trim();
      const manifest = await readManifest();
      await syncTracksToManifest(manifest);
      // Stage only occasions.json, studio files, and managed occasion folders (never unrelated untracked folders)
      const pathsToStage = ["occasions.json", "studio", "start-studio.sh", ...manifest.occasions.map(o => o.folder)];
      const existing = [];
      for (const p of pathsToStage) {
        try { await stat(resolveInsideRepo(p)); existing.push(p); } catch {}
      }
      await execFileAsync("git", ["add", "-A", "--", ...existing], { cwd: REPO_DIR });
      const { stdout: staged } = await execFileAsync("git", ["diff", "--cached", "--name-only"], { cwd: REPO_DIR });
      let commitOut = "No new changes to commit.";
      if (staged.trim()) {
        const resCommit = await execFileAsync("git", ["commit", "-m", message], { cwd: REPO_DIR });
        commitOut = (resCommit.stdout || resCommit.stderr || "").trim();
      }
      const resPush = await execFileAsync("git", ["push", "origin", "HEAD"], { cwd: REPO_DIR });
      const git = await gitInfo();
      return sendJson(res, 200, {
        ok: true,
        commit: commitOut,
        push: (resPush.stdout || resPush.stderr || "Pushed to GitHub").trim(),
        git,
      });
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    sendJson(res, error.status || 500, { error: error.message || "Server error" });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Mr. Bean Music Space Studio running at http://localhost:${PORT}`);
  console.log(`Repository: ${REPO_DIR}`);
});
