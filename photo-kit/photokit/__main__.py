import argparse
import json
import os
import secrets
import sys

from . import jobs, mat


def main(argv=None):
    parser = argparse.ArgumentParser(prog="python -m photokit", description="Photos to panoramas, photo spheres and 3D models.")
    commands = parser.add_subparsers(dest="command", required=True)

    run = commands.add_parser("run", help="run one job on local files")
    run.add_argument("kind", choices=jobs.KINDS)
    run.add_argument("out")
    run.add_argument("photos", nargs="+")
    run.add_argument("--option", action="append", default=[], metavar="KEY=VALUE")

    sheet = commands.add_parser("mat", help="write the printable marker mat to standard output")
    sheet.add_argument("paper", choices=sorted(mat.PAPERS))
    sheet.add_argument("--format", choices=("pdf", "svg"), default="pdf")

    serve = commands.add_parser("serve", help="serve the HTTP interface")
    serve.add_argument("--data", required=True, help="folder for job files")
    serve.add_argument("--host", default="127.0.0.1", help="default: this machine only")
    serve.add_argument("--port", type=int, default=8787)
    serve.add_argument("--allow-origin", help="one web origin allowed to call from a browser")

    stored = commands.add_parser("_job")
    stored.add_argument("dir")

    args = parser.parse_args(argv)
    if args.command == "run":
        options = dict(item.split("=", 1) for item in args.option)
        result = jobs.run(args.kind, args.photos, args.out, options)
        print(json.dumps(result, indent=1))
        return 0 if result["status"] == "done" else 1
    if args.command == "mat":
        if args.format == "pdf":
            sys.stdout.buffer.write(mat.pdf(args.paper))
        else:
            print(mat.svg(args.paper))
    elif args.command == "_job":
        jobs.run_stored(args.dir)
    else:
        from . import server

        token = os.environ.get("PHOTOKIT_TOKEN")
        if not token:
            token = secrets.token_urlsafe(24)
            print(f"PHOTOKIT_TOKEN is not set. Token for this run: {token}", file=sys.stderr)
        httpd = server.make(args.data, token, args.host, args.port, args.allow_origin)
        print(f"photo-kit on http://{args.host}:{args.port}", file=sys.stderr)
        httpd.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
