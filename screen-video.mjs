import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';

function ffmpegPath() {
  const links = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe');
  return (links && existsSync(links) ? links : 'ffmpeg.exe');
}

export function streamVideo(res, powershell, captureArgs, height) {
  const level = height === '1440' ? '5.0' : '4.0';
  const encoder = spawn(ffmpegPath(), [
    '-hide_banner', '-loglevel', 'error', '-analyzeduration', '0', '-probesize', '32768',
    '-use_wallclock_as_timestamps', '1', '-f', 'mjpeg', '-framerate', '10', '-i', 'pipe:0',
    '-an', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'libx264', '-profile:v', 'baseline',
    '-level:v', level, '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-tune', 'zerolatency',
    '-threads', '4', '-crf', '21', '-maxrate', '5M', '-bufsize', '5M', '-g', '20',
    '-fps_mode', 'vfr', '-f', 'mp4', '-movflags', '+empty_moov+default_base_moof+frag_every_frame',
    '-flush_packets', '1', 'pipe:1'
  ], {windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
  const capture = spawn(powershell, [...captureArgs, '-VideoInput'], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  let stopped = false;
  let error = '';
  const timeout = setTimeout(fail, 14_000);
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timeout);
    capture.kill();
    encoder.kill();
  }
  function fail() {
    if (stopped) return;
    stop();
    if (error) console.error('Direct H.264 : ' + error.trim());
    if (res.destroyed) return;
    if (!res.headersSent) res.writeHead(503).end();
    else res.destroy();
  }
  res.once('close', stop);
  for (const child of [encoder, capture]) {
    child.once('error', fail);
    child.once('close', fail);
    child.stderr.on('data', data => { if (error.length < 2000) error += data.toString('utf8'); });
  }
  encoder.stdin.on('error', fail);
  capture.stdout.pipe(encoder.stdin);
  encoder.stdout.once('data', chunk => {
    if (stopped) return;
    res.writeHead(200, {'Content-Type': 'video/mp4', 'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin', 'X-Accel-Buffering': 'no'});
    res.write(chunk);
    encoder.stdout.pipe(res);
  });
  encoder.stdout.on('data', () => { if (!stopped) timeout.refresh(); });
}
