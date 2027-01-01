// The microphone, as record(). Echo cancelling and noise removal are turned off: they change how a voice sounds.
export function microphone({ media = navigator.mediaDevices } = {}) {
  return async ({ seconds }) => {
    const stream = await media.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false }, video: false });
    const context = new AudioContext();
    try {
      await context.resume();
      const source = context.createMediaStreamSource(stream);
      const tap = context.createScriptProcessor(4096, 1, 1); // old, but in every WebView without a second file to load
      const pieces = [];
      const wanted = Math.round(seconds * context.sampleRate);
      let got = 0;
      await new Promise((resolve, reject) => {
        const giveUp = setTimeout(() => reject(new Error('The microphone sent nothing.')), (seconds + 5) * 1000);
        tap.onaudioprocess = (e) => {
          if (got >= wanted) return;
          const piece = e.inputBuffer.getChannelData(0).slice(0, wanted - got);
          pieces.push(piece);
          got += piece.length;
          if (got >= wanted) { clearTimeout(giveUp); resolve(); }
        };
        source.connect(tap);
        tap.connect(context.destination);
      });
      const samples = new Float32Array(got);
      let at = 0;
      for (const p of pieces) { samples.set(p, at); at += p.length; }
      return { samples, rate: context.sampleRate };
    } finally {
      for (const track of stream.getTracks()) track.stop();
      await context.close();
    }
  };
}
