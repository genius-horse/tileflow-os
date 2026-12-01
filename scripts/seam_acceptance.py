#!/usr/bin/env python3
"""Compare the HTTP seam report and every heatmap pixel with analytic step edges."""

import argparse
import base64
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import tempfile
import zlib

from acceptance import Client, PNG_SIGNATURE, ROOT, check, finish, image_size, jobs_by_id, run_cli
from recovery_acceptance import instance


TILE_SIZE = 256
REOPEN_TILE_SIZE = 512


@dataclass(frozen=True)
class Case:
    name: str
    width: int
    height: int
    # If present, red jumps by 255 at x_edge and blue jumps by 192 at y_edge.
    x_edge: int = 0
    y_edge: int = 0
    thumbnail: tuple = ()


CASES = (
    Case("crossed-edges", 267, 271, 256, 256),
    Case("constant", 263, 73),
    Case("one-tile", 71, 63, 31, 27),
    Case("wide", 3520, 76, x_edge=256, thumbnail=(880, 19)),
    Case("tall", 76, 2320, y_edge=256, thumbnail=(19, 580)),
)


def rgb_png(width, height, rows):
    def chunk(kind, payload):
        return (struct.pack(">I", len(payload)) + kind + payload +
                struct.pack(">I", zlib.crc32(kind + payload)))

    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    scanlines = b"".join(b"\0" + row for row in rows)
    return PNG_SIGNATURE + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(scanlines)) + chunk(b"IEND", b"")


def step_value(i, edge, peak, blurred):
    if not edge:
        return 0
    if blurred:
        # The one-dimensional [1,4,6,4,1]/16 kernel mixes the two plateaus
        # in exactly four positions. Round the fractions to the nearest byte.
        weights = (1, 5, 11, 15)
        offset = i - (edge - 2)
        if 0 <= offset < len(weights):
            return (peak * weights[offset] + 8) // 16
    return peak if i >= edge else 0


def fixture(case, blurred=False):
    reds = [step_value(x, case.x_edge, 255, blurred) for x in range(case.width)]
    blues = [step_value(y, case.y_edge, 192, blurred) for y in range(case.height)]
    rows = {blue: b"".join(bytes((red, 53, blue)) for red in reds) for blue in set(blues)}
    return rgb_png(case.width, case.height, (rows[blue] for blue in blues))


def axis_errors(length, edge, peak):
    errors = [0] * length
    if edge and edge % TILE_SIZE == 0:
        # Each independent tile is constant along this axis. With no halo its
        # blur leaves the step intact at the boundary.
        for i in range(edge - 2, edge + 2):
            errors[i] = abs(step_value(i, edge, peak, True) - step_value(i, edge, peak, False))
    return errors


def expected_heat(case):
    x_errors = axis_errors(case.width, case.x_edge, 255)
    y_errors = axis_errors(case.height, case.y_edge, 192)
    # The axes are independent color channels. Count their union once.
    different = case.width * case.height - x_errors.count(0) * y_errors.count(0)
    max_delta = max(max(x_errors), max(y_errors))
    width, height = case.thumbnail or (case.width, case.height)

    def pool(errors, size):
        output = [0] * size
        for i, error in enumerate(errors):
            j = i * size // len(errors)
            output[j] = max(output[j], error)
        return output

    xs, ys = pool(x_errors, width), pool(y_errors, height)
    # Match the displayed colors, including peak intensity inside a reduced bin.
    def color(delta):
        return bytes((255, 96 + 159 * delta // 255, 20)) if delta else bytes((16, 22, 29))

    rows = {dy: b"".join(color(max(dx, dy)) for dx in xs) for dy in set(ys)}
    return different, max_delta, rgb_png(width, height, (rows[dy] for dy in ys))


def compare_png(binary, directory, name, actual, expected):
    first, second = (directory / (name + suffix) for suffix in ("-actual.png", "-expected.png"))
    first.write_bytes(actual)
    second.write_bytes(expected)
    run_cli(binary, "--compare", first, second)


def measure(client, job_id):
    return json.loads(client.call(f"/api/jobs/{job_id}/seams"))


def replace_stored_result(disk, job_id, replacement):
    # Prepare the negative control with the public filesystem API on our closed
    # private image. Only the final file is replaced; source and tiles stay valid.
    code = r'''
#include "tileflow/disk.hpp"
#include <iostream>
#include <iterator>
#include <string>
int main(int argc, char** argv) {
    if (argc != 3) return 2;
    tileflow::Disk disk(argv[1], 0);
    tileflow::Bytes data{std::istreambuf_iterator<char>(std::cin), {}};
    disk.put(std::string("/jobs/") + argv[2] + "/final.png", data);
}
'''
    tool = disk.parent / "replace-private-result"
    subprocess.run(["c++", "-std=c++17", "-pthread", "-I", str(ROOT / "include"), "-x", "c++", "-",
                    str(ROOT / "src/disk.cpp"), "-o", str(tool)], input=code, text=True, check=True, timeout=90)
    subprocess.run([str(tool), str(disk), str(job_id)], input=replacement, check=True, timeout=30)


def seam_acceptance(binary, web, directory):
    disk = directory / "private.img"
    reports, evidence, job_ids = {}, {}, {}
    with instance(binary, web, disk, delay=600, tile_size=TILE_SIZE) as (_, admin, port):
        alice, bob, anonymous = (Client(port) for _ in range(3))
        alice.login("alice")
        bob.login("bob")
        for case in CASES:
            job_id = alice.submit(case.name + ".png", fixture(case), "blur", "normal")
            job_ids[case.name] = job_id
            if case == CASES[0]:
                route = f"/api/jobs/{job_id}/seams"
                alice.call(route, status=409)
                anonymous.call(route, status=401)
                bob.call(route, status=404)
        admin.call("/api/jobs/2147483647/seams", status=404)
        invert = alice.submit("pointwise.png", fixture(CASES[2]), "invert", "normal")
        state = finish(admin, [*job_ids.values(), invert])
        alice.call(f"/api/jobs/{invert}/seams", status=400)

        for case in CASES:
            job_id = job_ids[case.name]
            report = measure(alice, job_id)
            check(measure(admin, job_id) == report, f"{case.name}: admin and owner reports differ")
            bob.call(f"/api/jobs/{job_id}/seams", status=404)
            count, delta, expected = expected_heat(case)
            stats = {"width": case.width, "height": case.height, "total_pixels": case.width * case.height,
                     "actual_different": 0, "actual_max_delta": 0,
                     "without_halo_different": count, "without_halo_max_delta": delta}
            actual_stats = {key: report[key] for key in stats}
            check(actual_stats == stats, f"{case.name}: expected {stats}, received {actual_stats}")
            heat = base64.b64decode(report["heatmap_png_base64"], validate=True)
            check(image_size(heat) == image_size(expected), f"{case.name}: unexpected heatmap size")
            compare_png(binary, directory, case.name + "-heat", heat, expected)
            downloaded = alice.call(f"/api/jobs/{job_id}/result")
            compare_png(binary, directory, case.name + "-blur", downloaded, fixture(case, blurred=True))
            tiles = jobs_by_id(state)[job_id]["total"]
            check((tiles == 1) == (case.name == "one-tile"), f"{case.name}: unexpected tile count {tiles}")
            reports[case.name] = report
            evidence[case.name] = {**stats, "job": job_id, "tiles": tiles, "heatmap_size": image_size(heat),
                                   "heatmap_sha256": hashlib.sha256(heat).hexdigest(),
                                   "result_sha256": hashlib.sha256(downloaded).hexdigest()}

        sample = (web / "demo.png").read_bytes()
        demo_job = alice.submit("demo.png", sample, "blur", "normal")
        demo_state = finish(admin, [demo_job])
        demo = measure(alice, demo_job)
        heat = base64.b64decode(demo.pop("heatmap_png_base64"), validate=True)
        check(demo["actual_different"] == demo["actual_max_delta"] == 0 and demo["without_halo_different"] > 0,
              "Bundled demo did not reproduce the expected halo effect")
        demo.update({"source_sha256": hashlib.sha256(sample).hexdigest(), "tiles": jobs_by_id(demo_state)[demo_job]["total"],
                     "heatmap_size": image_size(heat), "heatmap_sha256": hashlib.sha256(heat).hexdigest()})

    with instance(binary, web, disk, tile_size=REOPEN_TILE_SIZE) as (_, admin, port):
        alice, bob = Client(port), Client(port)
        alice.login("alice")
        bob.login("bob")
        for case in CASES:
            job_id = job_ids[case.name]
            check(measure(alice, job_id) == reports[case.name], f"{case.name}: seam report changed on restart")
            result = admin.call(f"/api/jobs/{job_id}/result")
            check(hashlib.sha256(result).hexdigest() == evidence[case.name]["result_sha256"],
                  f"{case.name}: stored result changed on restart")
            bob.call(f"/api/jobs/{job_id}/seams", status=404)

    constant = next(case for case in CASES if case.name == "constant")
    job_id = job_ids[constant.name]
    # The original pixel (0,53,0) becomes (17,132,66). Every pixel differs,
    # and its largest absolute channel difference is 79.
    row = bytes((17, 132, 66)) * constant.width
    replace_stored_result(disk, job_id, rgb_png(constant.width, constant.height, [row] * constant.height))
    with instance(binary, web, disk, tile_size=REOPEN_TILE_SIZE) as (_, admin, _):
        negative = measure(admin, job_id)
        changed = constant.width * constant.height
        expected = {**reports[constant.name], "actual_different": changed, "actual_max_delta": 79}
        check(negative == expected, "Replacing the final image did not produce the expected actual-only error")
    return {"tile_size_at_submit": TILE_SIZE, "tile_size_after_restart": REOPEN_TILE_SIZE, "cases": evidence,
            "bundled_demo": demo,
            "http_status": {"anonymous": 401, "other_owner": 404, "missing": 404, "unfinished_blur": 409,
                            "completed_invert": 400, "owner": 200, "admin": 200},
            "replaced_final_control": {"job": job_id, "actual_different": changed, "actual_max_delta": 79,
                                       "without_halo_different": 0, "without_halo_max_delta": 0},
            "analytic_result_and_heatmap_pixels_verified": True, "restart_identical": True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=ROOT / "build/tileflow")
    parser.add_argument("--web", type=Path, default=ROOT / "web")
    parser.add_argument("--evidence", type=Path, help="Write verified measurements and thumbnail hashes as JSON")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="tileflow-seams-") as temp:
        evidence = seam_acceptance(args.binary.resolve(), args.web.resolve(), Path(temp))
    if args.evidence:
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
    for name, case in evidence["cases"].items():
        print(f"{name}: actual {case['actual_different']}, without halo {case['without_halo_different']} "
              f"of {case['total_pixels']} pixels, maximum delta {case['without_halo_max_delta']}")
    print(f"Verified result pixels, heatmaps, access control and restart with tile size {REOPEN_TILE_SIZE}.")


if __name__ == "__main__":
    main()
