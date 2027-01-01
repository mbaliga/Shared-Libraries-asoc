"""Run from photo-kit/: python3 -m unittest discover -s tests -v. Every photo here is drawn by synth.py."""

import json
import struct
import sys
import tempfile
import unittest
import xml.dom.minidom
from pathlib import Path

sys.path[:0] = [str(Path(__file__).resolve().parent.parent), str(Path(__file__).resolve().parent)]

import cv2
import numpy as np

import synth
from photokit import carve, gpano, jobs, mat, mesh, sphere
from photokit.common import PhotoKitError, Report


class Temporary(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)

    def write(self, name, image):
        path = self.folder / name
        cv2.imwrite(str(path), image)
        return path


class Stitching(Temporary):
    def test_photosphere_matches_the_room(self):
        paths = synth.write_sphere_photos(self.folder)
        result = jobs.run("photosphere", paths, self.folder / "out", {"width": 2048})
        self.assertEqual(result["status"], "done", result)
        self.assertEqual(result["report"]["skipped"], [])
        self.assertGreater(result["report"]["coverage"], 0.99)
        data = (self.folder / "out" / "photosphere.jpg").read_bytes()
        self.assertIn(b'GPano:ProjectionType="equirectangular"', data)
        got = cv2.imread(str(self.folder / "out" / "photosphere.jpg"), cv2.IMREAD_GRAYSCALE)
        self.assertEqual(got.shape, (1024, 2048))
        truth = cv2.cvtColor(synth.room_colours(sphere.directions(0, 2048, 2048, 1024)), cv2.COLOR_BGR2GRAY)
        # Blurred a little, so a degree of tilt does not decide the test but a wrong join or a mirror does.
        blur = lambda a: cv2.GaussianBlur(a, (0, 0), 6).ravel()
        self.assertGreater(np.corrcoef(blur(got), blur(truth))[0, 1], 0.93)

    def test_photosphere_survives_a_handheld_turn(self):
        # Portrait photos, three rings, the camera 30 cm in front of a turning body: as a scanner app takes them.
        paths = []
        for i, (yaw, pitch) in enumerate((a * 36, p) for p in (0, 45, -45) for a in range(10)):
            image = synth.room_photo(yaw, pitch, width=900, height=1200, hfov=55, seed=i, radius=0.3)
            paths.append(self.write(f"{i:03d}.jpg", image))
        result = jobs.run("photosphere", paths, self.folder / "out", {"width": 1024})
        self.assertEqual(result["status"], "done", result)
        self.assertEqual(result["report"]["skipped"], [])
        self.assertTrue(any("one spot" in w for w in result["report"]["warnings"]), result["report"])
        got = cv2.imread(str(self.folder / "out" / "photosphere.jpg"), cv2.IMREAD_GRAYSCALE)
        truth = cv2.cvtColor(synth.room_colours(sphere.directions(0, 1024, 1024, 512)), cv2.COLOR_BGR2GRAY)
        seen = got > 0
        blur = lambda a: cv2.GaussianBlur(a, (0, 0), 3)[seen]
        self.assertGreater(np.corrcoef(blur(got), blur(truth))[0, 1], 0.75)

    def test_panorama_and_a_photo_that_does_not_belong(self):
        paths = [self.write(f"p{i}.jpg", synth.room_photo(yaw, 0, seed=i, hfov=55)) for i, yaw in enumerate((-50, -25, 0, 25, 50))]
        paths.append(self.write("stranger.jpg", synth._wall(99, 900)))
        result = jobs.run("panorama", paths, self.folder / "out")
        self.assertEqual(result["status"], "done", result)
        self.assertEqual(result["report"]["used"], [f"p{i}.jpg" for i in range(5)])
        self.assertEqual([s["name"] for s in result["report"]["skipped"]], ["stranger.jpg"])
        self.assertGreater(result["report"]["width"], 2.5 * 900)

    def test_mosaic_of_a_flat_wall(self):
        wall = synth._wall(11, 2400)
        paths = [self.write(f"m{i}.jpg", wall[y : y + 1500, x : x + 1200]) for i, (x, y) in enumerate((x, y) for y in (0, 700) for x in (0, 600, 1200))]
        result = jobs.run("mosaic", paths, self.folder / "out")
        self.assertEqual(result["status"], "done", result)
        self.assertAlmostEqual(result["report"]["width"], 2400, delta=60)
        self.assertAlmostEqual(result["report"]["height"], 2200, delta=60)

    def test_unrelated_photos_fail_with_advice(self):
        paths = [self.write(f"{i}.jpg", synth._wall(seed, 800)) for i, seed in enumerate((1, 2))]
        result = jobs.run("panorama", paths, self.folder / "out")
        self.assertEqual(result["status"], "failed")
        self.assertIn(result["error"]["code"], ("not-enough-overlap", "cannot-align", "stitch-failed"))


class ObjectModel(Temporary):
    def build(self, paths, options):
        result = jobs.run("object-model", paths, self.folder / "out", options)
        self.assertEqual(result["status"], "done", result)
        stl = (self.folder / "out" / "model.stl").read_bytes()
        count = struct.unpack("<I", stl[80:84])[0]
        self.assertEqual(len(stl), 84 + 50 * count)
        triangle = np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
        return result["report"], np.frombuffer(stl, triangle, offset=84)["v"].reshape(-1, 3)

    def assert_like_the_gadget(self, report, vertices, within):
        for got, true in zip(report["dimensionsMm"], synth.TRUE_DIMENSIONS):
            self.assertAlmostEqual(got, true, delta=within)
        self.assertAlmostEqual(report["volumeMm3"] / synth.TRUE_VOLUME, 1.0, delta=0.06)
        # The sunk pocket, which no outline can show: its floor is 14 mm below the top of the box.
        in_pocket = np.hypot(*(vertices[:, :2] - synth.POCKET_XY).T) < 6
        self.assertLess(vertices[in_pocket, 2].max(), synth.POCKET_FLOOR + 4)

    def test_on_the_mat_it_has_real_millimetres(self):
        report, vertices = self.build(synth.write_mat_photos(self.folder), {})
        self.assertEqual((report["viewpoints"], report["scaleFrom"]), ("mat", "mat"))
        self.assert_like_the_gadget(report, vertices, within=2)
        glb = (self.folder / "out" / "model.glb").read_bytes()
        magic, version, length = struct.unpack("<4sII", glb[:12])
        self.assertEqual((magic, version, length), (b"glTF", 2, len(glb)))

    def test_without_a_mat_one_measured_height_sets_the_size(self):
        paths = synth.write_mat_photos(self.folder, shots=synth.mat_shots(16, 14, 6), with_mat=False)
        report, vertices = self.build(paths, {"knownHeightMm": 54})
        self.assertEqual((report["viewpoints"], report["scaleFrom"]), ("photos", "knownHeightMm"))
        self.assert_like_the_gadget(report, vertices, within=3)

    def test_unrelated_photos_fail_with_advice(self):
        paths = [self.write(f"{i:02d}.jpg", synth._wall(i, 600)) for i in range(12)]
        result = jobs.run("object-model", paths, self.folder / "out")
        self.assertEqual(result["status"], "failed")
        self.assertIn(result["error"]["code"], ("cannot-align", "too-few-photos", "no-table", "no-object"), result)
        result = jobs.run("object-model", paths, self.folder / "out", {"mat": "yes"})
        self.assertEqual(result["error"]["code"], "too-few-photos")

    def test_a_shrunk_print_is_corrected_from_its_measured_line(self):
        report = Report()
        self.assertEqual(carve.printed_scale({"matLineMm": 95}, report), 0.95)
        self.assertEqual(report.warnings, [])
        self.assertEqual(carve.printed_scale({}, report), 1.0)
        self.assertIn("matLineMm", report.warnings[0])
        with self.assertRaises(PhotoKitError):
            carve.printed_scale({"matLineMm": 10}, report)


class RoomModel(Temporary):
    def test_room_comes_out_at_its_real_size(self):
        paths = synth.write_scan(self.folder)
        result = jobs.run("room-model", paths, self.folder / "out")
        self.assertEqual(result["status"], "done", result)
        for got, half in zip(result["report"]["dimensionsM"], synth.ROOM_HALF):
            self.assertAlmostEqual(got, 2 * half, delta=0.15)
        data = (self.folder / "out" / "model.glb").read_bytes()
        length = struct.unpack("<I", data[12:16])[0]
        position = json.loads(data[20 : 20 + length])["accessors"][0]
        np.testing.assert_allclose(position["min"], -synth.ROOM_HALF, atol=0.1)
        np.testing.assert_allclose(position["max"], synth.ROOM_HALF, atol=0.1)

    def test_frames_without_depth_are_named(self):
        paths = [p for p in synth.write_scan(self.folder) if not p.name.startswith("0000.depth")]
        result = jobs.run("room-model", paths, self.folder / "out", {"voxelM": 0.1})
        self.assertEqual(result["status"], "done", result)
        self.assertEqual(result["report"]["skipped"], [{"name": "0000.jpg", "reason": "has no depth or no pose"}])


class Pieces(unittest.TestCase):
    def test_mat_is_valid_svg_and_detectable(self):
        for paper in mat.PAPERS:
            xml.dom.minidom.parseString(mat.svg(paper))
            found = mat.detect(mat.raster(paper))
            self.assertEqual(sorted(i for i, _ in found), sorted(mat.layout(paper)))

    def test_mat_pdf_is_well_formed(self):
        for paper in mat.PAPERS:
            data = mat.pdf(paper)
            self.assertTrue(data.startswith(b"%PDF-1.4"))
            table = int(data.split(b"startxref\n")[1].split()[0])
            self.assertTrue(data[table:].startswith(b"xref"))
            offsets = [int(line.split()[0]) for line in data[table:].split(b"\n")[3:8]]
            for number, offset in enumerate(offsets, 1):
                self.assertTrue(data[offset:].startswith(b"%d 0 obj" % number))

    def test_sphere_mesh_is_closed_and_the_right_size(self):
        axis = np.arange(-12.0, 12.5, 1.0)
        x, y, z = np.meshgrid(axis, axis, axis, indexing="ij")
        vertices, faces = mesh.march(10 - np.sqrt(x * x + y * y + z * z), [-12.0] * 3, 1.0)
        edges = np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), axis=1)
        _, uses = np.unique(edges, axis=0, return_counts=True)
        self.assertTrue((uses == 2).all())
        self.assertAlmostEqual(mesh.volume(vertices, faces), 4 / 3 * np.pi * 1000, delta=80)

    def test_gpano_keeps_the_jpeg_readable(self):
        ok, data = cv2.imencode(".jpg", np.zeros((32, 64, 3), np.uint8))
        out = gpano.add_gpano(data.tobytes(), 64, 32)
        self.assertEqual(cv2.imdecode(np.frombuffer(out, np.uint8), cv2.IMREAD_COLOR).shape, (32, 64, 3))


if __name__ == "__main__":
    unittest.main()
