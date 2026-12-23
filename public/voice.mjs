const duration = 180_000;
const formats = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'];

export class VoiceRecorder {
  #take;
  #bars;

  constructor(meter, changed, failed) {
    this.changed = changed;
    this.failed = failed;
    this.#bars = Array.from({length: 24}, () => document.createElement('span'));
    meter.append(...this.#bars);
  }

  get take() { return this.#take; }

  async start(id) {
    if (this.#take) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      this.failed('Le microphone est indisponible. Ouvre RemoteCodex en HTTPS dans Chrome ou mets à jour l’APK Android.');
      return;
    }
    const take = {id, phase: 'requesting', chunks: []};
    this.#take = take;
    this.#bars.forEach(bar => bar.style.setProperty('--level', '.12'));
    this.changed();
    try {
      if (window.AudioContext) {
        take.context = new AudioContext();
        void take.context.resume().catch(() => {});
      }
      take.stream = await navigator.mediaDevices.getUserMedia({audio: {channelCount: 1}, video: false});
      if (this.#take !== take || document.hidden) {
        if (this.#take === take) this.cancel();
        else this.#release(take);
        return;
      }
      const mimeType = formats.find(format => MediaRecorder.isTypeSupported(format));
      const recorder = new MediaRecorder(take.stream, {mimeType, audioBitsPerSecond: 40_000});
      take.recorder = recorder;
      recorder.ondataavailable = event => { if (event.data.size) take.chunks.push(event.data); };
      recorder.onerror = () => {
        if (this.#take !== take) return;
        this.cancel();
        this.failed('L’enregistrement du vocal a été interrompu.');
      };
      recorder.onstop = () => {
        this.#release(take);
        if (this.#take !== take) return;
        const mime = recorder.mimeType || take.chunks[0]?.type || '';
        take.blob = new Blob(take.chunks, {type: mime.split(';')[0]});
        take.chunks = [];
        if (!take.blob.size) {
          this.cancel();
          this.failed('Le vocal est vide.');
          return;
        }
        take.phase = 'recorded';
        this.changed();
        const send = take.send;
        take.send = undefined;
        if (send) void this.finish(send);
      };
      recorder.start(250);
      take.phase = 'recording';
      take.timer = setTimeout(() => this.#stop(take), duration);
      if (take.context) this.#meter(take);
      this.changed();
    } catch (error) {
      if (this.#take !== take) return;
      this.cancel();
      this.failed(error.name === 'NotAllowedError' ? 'Autorise le microphone pour enregistrer un vocal.'
        : 'Impossible de démarrer le microphone.');
    }
  }

  async finish(send) {
    const take = this.#take;
    if (take?.phase === 'recording') {
      take.send = send;
      this.#stop(take);
    } else if (take?.phase === 'recorded') {
      take.phase = 'sending';
      this.changed();
      try {
        await send(take);
        if (this.#take === take) this.cancel();
      } catch (error) {
        if (this.#take !== take) return;
        take.phase = 'recorded';
        this.changed();
        this.failed(error.message);
      }
    }
  }

  cancel() {
    const take = this.#take;
    if (!take) return;
    this.#take = undefined;
    if (take.recorder?.state === 'recording') take.recorder.stop();
    this.#release(take);
    this.changed();
  }

  #stop(take) {
    if (take.recorder.state !== 'recording') return;
    take.phase = 'stopping';
    take.recorder.stop();
    this.#release(take);
    this.changed();
  }

  #release(take) {
    clearTimeout(take.timer);
    cancelAnimationFrame(take.frame);
    take.stream?.getTracks().forEach(track => track.stop());
    if (take.context && take.context.state !== 'closed') void take.context.close().catch(() => {});
  }

  #meter(take) {
    const analyser = take.context.createAnalyser();
    analyser.fftSize = 512;
    take.context.createMediaStreamSource(take.stream).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    const history = this.#bars.map(() => .12);
    let previous = 0;
    const update = time => {
      if (this.#take !== take || take.phase !== 'recording') return;
      if (time - previous >= 60) {
        analyser.getByteTimeDomainData(samples);
        const rms = Math.sqrt(samples.reduce((sum, value) => sum + ((value - 128) / 128) ** 2, 0) / samples.length);
        history.shift();
        history.push(Math.min(1, .12 + rms * 5));
        this.#bars.forEach((bar, index) => bar.style.setProperty('--level', history[index]));
        previous = time;
      }
      take.frame = requestAnimationFrame(update);
    };
    take.frame = requestAnimationFrame(update);
  }
}
