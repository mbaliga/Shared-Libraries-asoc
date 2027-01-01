// A small client for photo-job/1 (photo-kit/SPEC.md). No dependencies, and it calls only the server you give it.

export class PhotoKitError extends Error {
  constructor(code, message, job) {
    super(message);
    this.code = code;
    this.job = job;
  }
}

export function photoKit({ baseUrl, token, fetch: fetcher = globalThis.fetch.bind(globalThis) }) {
  const root = baseUrl.replace(/\/+$/, '');

  async function call(path, init = {}) {
    const res = await fetcher(root + path, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new PhotoKitError(body.error?.code ?? `http-${res.status}`, body.error?.message ?? res.statusText);
    }
    return res;
  }
  const json = async (path, init) => (await call(path, init)).json();

  return {
    /** The printable marker mat for object-model jobs, as a Blob: a PDF to print, or an SVG. */
    mat: async (paper = 'a4', format = 'pdf') =>
      (await call(`/v1/mat?paper=${encodeURIComponent(paper)}&format=${encodeURIComponent(format)}`)).blob(),

    /**
     * Uploads the photos, starts the job and waits for it. `photos` is a list of {name, blob}.
     * Resolves with the finished job; rejects with PhotoKitError (with `.job` for its report) if it fails.
     */
    async run(kind, photos, { options = {}, onProgress = () => {}, pollMs = 1500, signal } = {}) {
      let job = await json('/v1/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, options }),
        signal,
      });
      for (const [i, { name, blob }] of photos.entries()) {
        job = await json(`/v1/jobs/${job.id}/inputs/${encodeURIComponent(name)}`, { method: 'PUT', body: blob, signal });
        onProgress({ stage: 'upload', done: i + 1, total: photos.length, job });
      }
      job = await json(`/v1/jobs/${job.id}/start`, { method: 'POST', signal });
      while (job.status === 'queued' || job.status === 'running') {
        onProgress({ stage: job.status, job });
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        signal?.throwIfAborted();
        job = await json(`/v1/jobs/${job.id}`, { signal });
      }
      if (job.status !== 'done') throw new PhotoKitError(job.error?.code ?? 'failed', job.error?.message ?? 'The job failed.', job);
      return job;
    },

    /** One output file of a finished job, as a Blob. */
    output: async (job, name) => (await call(`/v1/jobs/${job.id}/outputs/${encodeURIComponent(name)}`)).blob(),

    /** Removes a job and its photos from the server. */
    remove: async (job) => {
      await call(`/v1/jobs/${job.id}`, { method: 'DELETE' });
    },
  };
}
