import * as fs from 'node:fs';
import * as path from 'node:path';

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const OTHER_ACCESS = 0o077;

/** Opens the private lock shared with mcp-tts without replacing its inode. */
export function openSpeechLock(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Speech lock ownership is unavailable');
  const configured = process.env.XDG_CACHE_HOME;
  const home = process.env.HOME;
  let base: string;
  if (configured !== undefined && configured !== '') {
    base = configured;
  } else {
    if (home === undefined || home === '') throw new Error('Speech cache directory is unavailable');
    base = path.join(home, '.cache');
  }
  const dir = path.join(base, 'mcp-tts');
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  const directory = fs.lstatSync(dir);
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & OTHER_ACCESS) !== 0) {
    throw new Error('Unsafe speech lock directory');
  }
  const fd = fs.openSync(
    path.join(dir, 'speech.lock'),
    fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW,
    PRIVATE_FILE_MODE,
  );
  try {
    const file = fs.fstatSync(fd);
    if (!file.isFile() || file.uid !== uid || (file.mode & OTHER_ACCESS) !== 0) throw new Error('Unsafe speech lock file');
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}
