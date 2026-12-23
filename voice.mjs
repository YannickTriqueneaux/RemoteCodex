import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, rmdir, stat, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';

const run = promisify(execFile);
const model = 'ggml-base-q5_1.bin';
export const voiceLimit = 4 * 1024 * 1024;
let transcribing = false;

export async function prepareVoice(state, mime, encoded, nativeAudio = false) {
  const type = mime === 'audio/webm' ? 'matroska' : mime === 'audio/mp4' ? 'mov' : mime === 'audio/ogg' ? 'ogg' : null;
  if (!type || typeof encoded !== 'string' || encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('Format de vocal non pris en charge.');
  }
  const data = Buffer.from(encoded, 'base64');
  if (!data.length || data.length > voiceLimit) throw new Error('Le vocal est vide ou dépasse 4 Mo.');
  const directory = resolve(state || process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'CodexRemote') || '.', 'whisper');
  const executable = process.platform === 'win32' ? join(directory, 'cpu-1.8.6', 'whisper-cli.exe') : 'whisper-cli';
  const required = process.platform === 'win32' ? [join(directory, model), executable] : [join(directory, model)];
  if (!nativeAudio && !(await Promise.all(required.map(path => stat(path).catch(() => null)))).every(file => file?.isFile())) {
    throw new Error('La transcription vocale est indisponible. Lance setup-voice.ps1 sur le PC.');
  }
  if (transcribing) throw new Error('Le PC prépare déjà un vocal. Réessaie dans un instant.');
  transcribing = true;
  try {
    await mkdir(directory, {recursive: true});
    const temporary = await mkdtemp(join(directory, 'voice-'));
    const source = join(temporary, 'recording');
    const wav = join(temporary, 'recording.wav');
    const audio = join(temporary, 'vocal.ogg');
    const transcript = join(temporary, 'transcript.txt');
    try {
      await writeFile(source, data, {mode: 0o600});
      const options = {windowsHide: true, timeout: 10_000, maxBuffer: 128_000};
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'file',
        '-f', type, '-i', source, '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-t', '180', wav], options);
      let text = '';
      if (!nativeAudio) {
        await run(executable, ['-m', join(directory, model), '-f', wav, '-l', 'auto', '-otxt', '-of',
          join(temporary, 'transcript'), '-nt', '-ng'], {...options, timeout: 65_000});
        text = (await readFile(transcript, 'utf8')).trim();
        if (!text || /^(?:\[[^\]]+\]\s*)+$/.test(text)) throw new Error('Aucune parole reconnue dans le vocal.');
      }
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', wav,
        '-c:a', 'libopus', '-b:a', '32k', audio], options);
      return {text: text.slice(0, 50_000), attachment: {name: 'Vocal.ogg', data: (await readFile(audio)).toString('base64')}};
    } catch (error) {
      if (error.cmd) throw new Error(nativeAudio ? 'Le PC ne peut pas lire ce vocal. Vérifie l’installation de FFmpeg.'
        : 'Le PC ne peut pas transcrire ce vocal. Vérifie l’installation de FFmpeg et de Whisper.');
      throw error;
    } finally {
      await Promise.all([source, wav, audio, transcript].map(file => rm(file, {force: true})));
      await rmdir(temporary);
    }
  } finally {
    transcribing = false;
  }
}
