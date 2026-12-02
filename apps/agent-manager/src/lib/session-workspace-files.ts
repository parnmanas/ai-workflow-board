// User-selected files are copied into the native session's recorded working directory.
// The RPC never opens an archive or interprets its contents.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, opendir, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { FsBrowser } from './fs-browser.js';
import { AGENT_MANAGER_HOME } from './constants.js';

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ENTRIES = 1000;

function failure(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function validName(name: unknown): name is string {
  return typeof name === 'string' && !!name && Buffer.byteLength(name) <= 255
    && !name.startsWith('.') && !/[. ]$/.test(name)
    && !/[<>:"/\\|?*\x00-\x1f\x7f\p{Surrogate}]/u.test(name)
    && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³]) *(?:\.|$)/i.test(name);
}

function controlDirectory(path: string, managerHome: string): boolean {
  if (path.split(sep).some(part => /^(?:\.git|\.hg|\.svn|\.ssh|\.gnupg)$/i.test(part))) return true;
  const subpath = relative(managerHome, path);
  return subpath === '' || (!isAbsolute(subpath) && subpath !== '..' && !subpath.startsWith('..' + sep));
}

function fileBytes(value: unknown): Buffer {
  if (typeof value !== 'string') throw failure('bad_request', 'Missing file contents.');
  if (value.length > Math.ceil(MAX_BYTES / 3) * 4) throw failure('file_too_large', 'The upload exceeds 5 MiB.');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > MAX_BYTES) throw failure('file_too_large', 'The upload exceeds 5 MiB.');
  if (bytes.toString('base64') !== value) throw failure('bad_request', 'Invalid file encoding.');
  return bytes;
}

export interface WorkspaceFileRequest {
  directory?: string;
  file_name?: string;
  file_base64?: string;
}

async function listDirectory(directory: string, path: string, canonical: string, managerHome: string) {
  const entries: { name: string; type: 'file' | 'directory' }[] = [];
  let truncated = false;
  const dir = await opendir(directory);
  for await (const entry of dir) {
    if (!validName(entry.name) || !(entry.isFile() || entry.isDirectory())) continue;
    if (entry.isDirectory() && controlDirectory(join(canonical, entry.name), managerHome)) continue;
    if (entries.length === MAX_ENTRIES) {
      truncated = true;
      break;
    }
    entries.push({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' });
  }
  entries.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  return { path, entries, truncated };
}

async function writeUpload(directory: string, path: string, request: WorkspaceFileRequest, checkDirectory: () => Promise<void>) {
  const name = request.file_name;
  if (!validName(name)) throw failure('invalid_path', 'Choose a regular, non-hidden filename.');
  const bytes = fileBytes(request.file_base64);
  const temporary = join(directory, '.awb-upload-' + randomUUID());
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await checkDirectory();
    // Publish the complete file in one no-replace operation, including on a racing upload.
    await link(temporary, join(directory, name));
  } finally {
    await unlink(temporary);
  }
  return { path: path ? path + '/' + name : name, size: bytes.length };
}

export async function workspaceFiles(
  cwd: string,
  scope: Pick<FsBrowser, 'allowsRealPath'>,
  op: 'workspace_list' | 'workspace_upload',
  request: WorkspaceFileRequest,
) {
  const path = request.directory;
  if (typeof path !== 'string' || path.length > 4096 || (path !== '' && !path.split('/').every(validName))) {
    throw failure('invalid_path', 'Choose a folder inside the session working directory.');
  }
  if (!isAbsolute(cwd)) throw failure('not_found', 'The session working directory is unavailable.');
  const denied = () => failure('path_denied', 'This folder is outside the available session workspace.');
  try {
    const root = await realpath(cwd);
    if (!scope.allowsRealPath(root) || !(await lstat(cwd)).isDirectory()) throw denied();
    const expected = join(root, path);
    const managerHome = await realpath(AGENT_MANAGER_HOME).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return resolve(AGENT_MANAGER_HOME);
      throw error;
    });
    if (controlDirectory(expected, managerHome)) throw denied();
    if (relative(expected, await realpath(expected)) !== '') throw denied();
    const original = await lstat(expected);
    if (!original.isDirectory()) throw failure('not_found', 'Folder not found.');
    // On Linux, anchor operations to an opened directory. Replacing an ancestor with
    // a symlink after validation cannot redirect a file creation or the final link.
    const directory = process.platform === 'linux'
      ? await open(expected, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      : undefined;
    try {
      const target = directory ? '/proc/self/fd/' + directory.fd : expected;
      const checkDirectory = async () => {
        if (relative(expected, await realpath(target)) !== '') throw denied();
        const current = directory ? await directory.stat() : await lstat(expected);
        if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) throw denied();
      };
      await checkDirectory();
      if (op === 'workspace_upload') return await writeUpload(target, path, request, checkDirectory);
      const result = await listDirectory(target, path, expected, managerHome);
      await checkDirectory();
      return result;
    } finally {
      await directory?.close();
    }
  } catch (error) {
    switch ((error as NodeJS.ErrnoException).code) {
      case 'ENOENT': case 'ENOTDIR': throw failure('not_found', 'Folder not found.');
      case 'EEXIST': throw failure('file_exists', 'A file with that name already exists.');
      case 'ELOOP': case 'EACCES': case 'EPERM': throw denied();
      case 'invalid_path': case 'bad_request': case 'file_too_large': case 'not_found': case 'path_denied': throw error;
      default: throw failure('io_error', 'The Runtime Host could not complete the file operation.');
    }
  }
}
