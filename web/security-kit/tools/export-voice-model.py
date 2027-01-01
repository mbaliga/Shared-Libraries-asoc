#!/usr/bin/env python3
"""Makes voice-model.bin from Resemblyzer's published package, without PyTorch and without running its code.

    python3 -m pip download --no-deps Resemblyzer==0.1.4 -d /tmp/rz
    python3 -I export-voice-model.py /tmp/rz/Resemblyzer-0.1.4-py3-none-any.whl voice-model.bin

The weights file inside is a Python pickle, which can run code when loaded. It is read here with a loader that
allows only the three names a PyTorch weights file needs, and the package's hash is checked first.
"""
import collections, hashlib, io, pickle, struct, sys, zipfile

WHEEL_SHA256 = "8f12eb2f1a9982d32e8db7856de754709b59c93a77bcf0ff536584b619a9dd1f"
MAGIC = 0x1950A86A20F9469CFC6C


def load(stream):
    storages = {}

    class Storage:
        def __init__(self, key, size):
            self.key, self.size, self.data = key, size, None

    def rebuild(storage, offset, shape, stride, *_):
        return (storage, offset, shape, stride)

    class Only(pickle.Unpickler):
        def find_class(self, module, name):
            if (module, name) == ("collections", "OrderedDict"):
                return collections.OrderedDict
            if (module, name) == ("torch._utils", "_rebuild_tensor_v2"):
                return rebuild
            if module == "torch" and name in ("FloatStorage", "LongStorage", "DoubleStorage", "IntStorage"):
                return name
            raise pickle.UnpicklingError(f"refused: {module}.{name}")

        def persistent_load(self, pid):
            kind, storage_type, key, _device, size, *_ = pid
            assert kind == "storage"
            return storages.setdefault(key, Storage((key, storage_type), size))

    if Only(stream).load() != MAGIC:
        raise ValueError("not a PyTorch legacy weights file")
    Only(stream).load()  # protocol version
    Only(stream).load()  # system info
    state = Only(stream).load()
    width = {"FloatStorage": 4, "LongStorage": 8, "DoubleStorage": 8, "IntStorage": 4}
    for key in Only(stream).load():
        storage = storages[key]
        (count,) = struct.unpack("<q", stream.read(8))
        storage.data = stream.read(count * width[storage.key[1]])
    return state


def values(tensor):
    storage, offset, shape, stride = tensor
    want = 1
    for n in shape:
        want *= n
    expected = tuple(_product(shape[i + 1:]) for i in range(len(shape)))
    assert storage.key[1] == "FloatStorage" and tuple(stride) == expected, "unexpected tensor layout"
    return storage.data[offset * 4:(offset + want) * 4]


def _product(ns):
    p = 1
    for n in ns:
        p *= n
    return p


def main(wheel, out):
    blob = open(wheel, "rb").read()
    if hashlib.sha256(blob).hexdigest() != WHEEL_SHA256:
        sys.exit("The package is not the one this script was checked against.")
    weights = zipfile.ZipFile(io.BytesIO(blob)).read("resemblyzer/pretrained.pt")
    state = load(io.BytesIO(weights))["model_state"]
    names = [f"lstm.{part}_l{layer}" for layer in range(3) for part in ("weight_ih", "weight_hh", "bias_ih", "bias_hh")]
    data = b"".join(values(state[n]) for n in names + ["linear.weight", "linear.bias"])
    open(out, "wb").write(data)
    print(f"{out}: {len(data)} bytes, sha256 {hashlib.sha256(data).hexdigest()}")


if __name__ == "__main__":
    main(*sys.argv[1:3])
