// The microphone, as record(). Echo cancelling and noise removal are turned off: they change how a voice sounds.
export function microphone({ media = navigator.mediaDevices } = {}) {
  return async ({ seconds }) => {
    const stream = await media.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false }, video: false });
    let context = null;
    let giveUp;
    try {
      context = new AudioContext();
      const pieces = [];
      let got = 0;
      // The timer starts first: resume() can wait for ever where sound needs a tap to start.
      const late = new Promise((_, reject) => { giveUp = setTimeout(() => reject(new Error('The microphone sent nothing.')), (seconds + 5) * 1000); });
      const heard = (async () => {
        await context.resume();
        const source = context.createMediaStreamSource(stream);
        const tap = context.createScriptProcessor(4096, 1, 1); // old, but in every WebView without a second file to load
        const wanted = Math.round(seconds * context.sampleRate);
        await new Promise((resolve) => {
          tap.onaudioprocess = (e) => {
            if (got >= wanted) return;
            const piece = e.inputBuffer.getChannelData(0).slice(0, wanted - got);
            pieces.push(piece);
            got += piece.length;
            if (got >= wanted) resolve();
          };
          source.connect(tap);
          tap.connect(context.destination);
        });
      })();
      await Promise.race([heard, late]);
      const samples = new Float32Array(got);
      let at = 0;
      for (const p of pieces) { samples.set(p, at); at += p.length; }
      return { samples, rate: context.sampleRate };
    } finally {
      clearTimeout(giveUp);
      for (const track of stream.getTracks()) track.stop();
      await context?.close().catch(() => {});
    }
  };
}
