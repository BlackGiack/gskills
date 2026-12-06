#!/usr/bin/env python3
"""Read test files and optional paired revisions; tests run only with --run-go-coverage.

Normal collection never imports or executes project code. Coverage can instead be
imported with --coverage PROFILE --coverage-meta META (explicit provenance).
"""
import argparse
import base64
from contextlib import contextmanager
import datetime
from fnmatch import fnmatchcase
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile

from go_workspace import coverage_workspace, modules, validate_module_replacements, workspace

SKIP = {'.git', '.hg', '.svn', '.maintenance', 'node_modules', 'vendor', '__pycache__', '.venv', 'venv', 'appedia', 'appediff', '.next'}
CODE = {'.go', '.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.tf'}
MANIFESTS = {'go.mod', 'go.sum', 'go.work', 'go.work.sum', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'pyproject.toml', 'uv.lock', 'requirements.txt'}
MAX_IMAGE = 5 * 1024 * 1024

def digest(raw):
    return hashlib.sha256(raw).hexdigest()

def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()

def safe(path):
    return isinstance(path, str) and bool(path) and not path.startswith('/') and not any(x in path for x in ['\\', ':', '\x00']) and all(x not in ('.', '..') for x in path.split('/'))

def test_file(path):
    p = Path(path)
    return (p.name.endswith('_test.go') or p.name.startswith('test_') and p.suffix == '.py' or p.name.endswith('_test.py') or bool(re.search(r'[._](test|spec)\.[cm]?[jt]sx?$', p.name)) or any(x in {'test', 'tests', '__tests__'} for x in p.parts[:-1]) and p.suffix in CODE)

def coverage_rows(path):
    lines = Path(path).read_text().splitlines()
    if not lines or lines[0] not in ('mode: set', 'mode: count', 'mode: atomic'):
        raise ValueError('invalid Go coverage profile header')
    counts = {}
    seen = set()
    for line in lines[1:]:
        location, statements, hits = line.rsplit(' ', 2)
        if location in seen:
            raise ValueError('duplicate coverage block; merge profiles with the Go tools first')
        seen.add(location)
        match = re.match(r'^(.+):\d+\.\d+,\d+\.\d+$', location)
        if not match:
            raise ValueError('invalid Go coverage block location')
        package = match[1].rsplit('/', 1)[0]
        number, count = int(statements), int(hits)
        if number < 0 or count < 0:
            raise ValueError('negative coverage counts')
        total, covered = counts.get(package, (0, 0))
        counts[package] = total + number, covered + (number if count else 0)
    return lines[0][6:], [dict(path=p, statements=t, covered=c) for p, (t, c) in sorted(counts.items())]

def collect(root, revision, extra, exclude, base_ref=None, allow_new_artifacts=False, names=None, ignore=(), explicit_root=None):
    def allowed(path):
        return (safe(path) and not any(part in SKIP | exclude for part in Path(path).parts[:-1])
                and not any(path == prefix or path.startswith(prefix + '/') for prefix in (*ignore, *(x for x in exclude if '/' in x))))
    if names is None:
        names = source_paths(root, base_ref, ignore)
    selected = set(names)
    if base_ref:
        read = lambda path: subprocess.check_output(['git', 'show', f'{base_ref}:{path}'], cwd=root, stderr=subprocess.DEVNULL)
    else:
        def read(path):
            if path not in selected and explicit_root and regular_file(explicit_root, path):
                return (explicit_root / path).read_bytes()
            return (root / path).read_bytes()
    files, sources = {}, {}
    for path in sorted(set(names) | set(extra)):
        if not path:
            continue
        if not base_ref and path not in extra and (not (root / path).is_file() or (root / path).is_symlink() or not (root / path).resolve().is_relative_to(root)):
            continue
        if path in extra:
            if not safe(path):
                raise ValueError(f'invalid repository-relative extra file: {path}')
            if not base_ref and (not (root / path).resolve().is_relative_to(root) or (root / path).is_symlink()):
                raise ValueError(f'extra file escapes root or is a symlink: {path}')
        elif not allowed(path):
            continue
        is_source = path in selected and allowed(path) and (Path(path).suffix in CODE or Path(path).name in MANIFESTS)
        if not (is_source or path in extra):
            continue
        try:
            raw = read(path)
        except (FileNotFoundError, subprocess.CalledProcessError):
            if base_ref or allow_new_artifacts and path in extra:  # Project tests may produce a new artifact.
                continue
            raise
        if is_source:
            sources[path] = digest(raw)
        if path not in extra and not test_file(path):
            continue
        entry = {'sha256': digest(raw)}
        suffix = Path(path).suffix.lower()
        if suffix in {'.png', '.jpg', '.jpeg', '.webp', '.gif'}:
            if len(raw) > MAX_IMAGE:
                raise ValueError(f'image exceeds 5 MiB: {path}')
            mime = {'.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp', '.gif': 'gif'}[suffix]
            entry['image'] = f'data:image/{mime};base64,' + base64.b64encode(raw).decode()
        else:
            try:
                entry['source'] = raw.decode('utf-8')
            except UnicodeDecodeError:
                entry['source'] = None
                print(f'warning: {revision}: {path}: source is not UTF-8; retained SHA-256 without source text', file=sys.stderr)
        files[path] = entry
    fingerprint = digest(json.dumps({'sources': sources, 'exclude': sorted(exclude)}, sort_keys=True, separators=(',', ':')).encode())
    return {'revision': revision, 'fingerprint': fingerprint, 'files': files}

def source_paths(root, base_ref=None, ignore=(), snapshot=False):
    git_tree = False
    if not snapshot and not base_ref:
        try:
            git_tree = subprocess.run(
                ['git', 'rev-parse', '--is-inside-work-tree'], cwd=root, capture_output=True, text=True,
            ).stdout.strip() == 'true'
        except FileNotFoundError:
            pass
    if base_ref or git_tree:
        command = ['git', 'ls-tree', '-r', '--name-only', '-z', base_ref] if base_ref else ['git', 'ls-files', '--cached', '-z']
        paths = subprocess.check_output(command, cwd=root).decode().split('\0')
    else:
        paths = []
        for directory, dirs, files in os.walk(root):
            dirs[:] = sorted(d for d in dirs if d not in {'.git', '.hg', '.svn', '.maintenance', 'node_modules', '__pycache__', '.venv', 'venv'}
                             and not (Path(directory) / d).is_symlink())
            paths.extend((Path(directory) / file).relative_to(root).as_posix() for file in files)
    return sorted({p for p in paths if safe(p) and not any(p == prefix or p.startswith(prefix + '/') for prefix in ignore)
                   and (base_ref or regular_file(root, p))})


def regular_file(root, name):
    path = root / name
    return path.is_file() and path.resolve() == path


def glob_matches(path, pattern):
    def match(parts, rules):
        if not rules:
            return not parts
        if rules[0] == '**':
            return match(parts, rules[1:]) or bool(parts and match(parts[1:], rules))
        return bool(parts and fnmatchcase(parts[0], rules[0]) and match(parts[1:], rules[1:]))
    return match(path.split('/'), pattern.split('/'))


def assert_inputs(root, hashes):
    for name, expected in hashes.items():
        if not regular_file(root, name) or digest((root / name).read_bytes()) != expected:
            raise ValueError(f'source changed during coverage execution: {name}; collect again before attributing the result')


@contextmanager
def coverage_checkout(root, names):
    with tempfile.TemporaryDirectory(prefix='test-evidence-') as temp:
        sandbox = Path(temp)
        checkout = sandbox / 'source'
        checkout.mkdir()
        hashes = {}
        for name in names:
            if not regular_file(root, name):
                raise ValueError(f'coverage input disappeared while copying: {name}')
            target = checkout / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(root / name, target)
            hashes[name] = digest(target.read_bytes())
        yield sandbox, checkout, hashes


def run_checked(command, cwd, env, log, checkout, hashes):
    result = subprocess.run(command, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT)
    assert_inputs(checkout, hashes)
    return result.returncode


def run_go_coverage(root, args, data, names, exclude, extra):
    """Run setup and test jobs against a disposable copy of the selected endpoint."""
    log_path = args.out.with_suffix('.go-test.jsonl')
    raw_path = args.out.with_suffix('.coverage.out')
    raw_path.unlink(missing_ok=True)
    overrides = dict(pair.split('=', 1) for pair in args.go_env)
    setups = [shlex.split(command) for command in args.pre_test]
    with coverage_checkout(root, names) as (sandbox, checkout, hashes), log_path.open('w') as log:
        before = collect(checkout, args.revision, extra, exclude, names=names, ignore=args.ignore_path, allow_new_artifacts=True)
        if before['fingerprint'] != data['head']['fingerprint']:
            raise ValueError('source changed while copying the coverage snapshot')
        config = workspace(checkout)
        original = args.source_root.resolve() if args.source_root else root
        members = modules(checkout, config, original, require_all=True)
        validate_module_replacements(checkout, members, config)
        jobs = [checkout] if args.go_package else members
        packages = args.go_package or ['./...']
        flags = ['go', 'test', '-json', '-count=1', '-timeout=3m', '-covermode=atomic']
        if args.go_tags:
            flags += ['-tags', args.go_tags]

        def environment(module):
            return {**os.environ, **{k: v.replace('{module}', str(module)) for k, v in overrides.items()},
                    'GOWORK': selected_workspace}

        selected_workspace = coverage_workspace(checkout, original, config, os.environ)
        if selected_workspace not in ('off', str(checkout / 'go.work')):
            alternate = Path(selected_workspace)
            hashes[alternate.name] = digest(alternate.read_bytes())
        code = 0
        for command in setups:
            print('setup: ' + shlex.join(command), file=log, flush=True)
            code = run_checked(command, checkout, environment(checkout), log, checkout, hashes)
            if code:
                break

        profiles = []
        probe_environment = []
        versions = []
        job_paths = [job.relative_to(checkout).as_posix() for job in jobs]
        if not code:
            for index, (job, rel) in enumerate(zip(jobs, job_paths)):
                profile = sandbox / f'{index}.out'
                env = environment(job)
                command = flags + [f'-coverprofile={profile}', *packages]
                print(f'module {rel}: ' + shlex.join(flags + packages), file=log, flush=True)
                status = run_checked(command, job, env, log, checkout, hashes)
                code = code or status
                if profile.is_file():
                    profiles.append(profile)
                tools = subprocess.run(['go', 'version'], cwd=job, env=env, text=True, capture_output=True)
                variables = subprocess.run(['go', 'env', '-json', 'GOOS', 'GOARCH', 'CGO_ENABLED', 'GOFLAGS'], cwd=job, env=env, text=True, capture_output=True)
                if tools.returncode or variables.returncode:
                    code = code or 1
                else:
                    versions.append(tools.stdout.replace(str(checkout), '{root}').strip())
                    probe_environment.append(json.loads(variables.stdout.replace(str(checkout), '{root}')))

        after = collect(checkout, args.revision, extra, exclude, names=names, ignore=args.ignore_path, allow_new_artifacts=True)
        after['files'] = {**data['head']['files'], **after['files']}
        data['head'] = after
        rows = []
        profile_text = None
        if profiles:
            blocks = []
            for profile in profiles:
                mode, _ = coverage_rows(profile)
                if mode != 'atomic':
                    raise ValueError(f'unexpected Go coverage mode {mode}')
                blocks.extend(profile.read_text().splitlines()[1:])
            profile_text = '\n'.join(['mode: atomic', *sorted(blocks)]) + '\n'
            merged = sandbox / 'merged.out'
            merged.write_text(profile_text)
            _, rows = coverage_rows(merged)
            raw_path.write_text(profile_text)
        if len(profiles) != len(jobs):
            code = code or 1
        data['coverage']['head'] = dict(
            metric='statements', mode='atomic', packages=rows, fingerprint=after['fingerprint'],
            revision=args.revision, command=shlex.join(flags + ['-coverprofile=<profile>', *packages]),
            scope=json.dumps(dict(modules=job_paths, packages=packages, tags=args.go_tags, coverpkg='package-local',
                                  setup=digest(json.dumps(setups).encode())), sort_keys=True),
            collectedAt=now(), result='failed' if code else 'passed',
            toolchain='; '.join(dict.fromkeys(versions)),
            environment=dict(go=probe_environment, overrides=digest(json.dumps(overrides, sort_keys=True).encode())),
        )
        if profile_text is not None:
            data['coverage']['head']['profile'] = profile_text
        return code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True, type=Path)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--revision', default='WORKTREE')
    parser.add_argument('--base-ref')
    parser.add_argument('--base-root', type=Path)
    parser.add_argument('--base-revision', default='BASE')
    parser.add_argument('--exclude', default='')
    parser.add_argument('--snapshot', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--explicit-root', type=Path, help=argparse.SUPPRESS)
    parser.add_argument('--ignore-path', action='append', default=[])
    parser.add_argument('--source-root', type=Path)
    parser.add_argument('--file-glob', action='append', default=[])
    parser.add_argument('--allow-missing-files', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--file', action='append', default=[], help='Extra repository-relative evidence file or screenshot to embed')
    parser.add_argument('--coverage', type=Path)
    parser.add_argument('--coverage-meta', type=Path)
    parser.add_argument('--run-go-coverage', action='store_true', help='Explicitly execute Go tests and collect their profile')
    parser.add_argument('--go-tags', default='')
    parser.add_argument('--go-package', action='append', default=[])
    parser.add_argument('--go-env', action='append', default=[])
    parser.add_argument('--pre-test', action='append', default=[])
    args = parser.parse_args()
    root = args.root.resolve()
    exclude = {value.strip() for value in args.exclude.split(',') if value.strip()}
    if args.base_ref and args.base_root:
        parser.error('choose --base-ref or --base-root')
    if args.run_go_coverage and args.coverage:
        parser.error('choose coverage execution or profile import')
    if bool(args.coverage) != bool(args.coverage_meta):
        parser.error('profile import requires both --coverage and --coverage-meta')
    if not args.run_go_coverage and (args.go_env or args.pre_test or args.go_package or args.go_tags):
        parser.error('Go run options require --run-go-coverage')
    for pair in args.go_env:
        if not re.match(r'^[A-Za-z_][A-Za-z_0-9]*=', pair) or pair.startswith('GOWORK='):
            parser.error('--go-env requires NAME=VALUE; workspace selection is automatic')
    for command in args.pre_test:
        if not shlex.split(command):
            parser.error('--pre-test requires a command')
    for pattern in args.file_glob:
        if not safe(pattern):
            parser.error('--file-glob requires a repository-relative pattern')

    outputs = [args.out, args.out.with_suffix('.go-test.jsonl'), args.out.with_suffix('.coverage.out')] if args.run_go_coverage else [args.out]
    output_paths = [output.resolve().relative_to(root).as_posix() for output in outputs
                    if output.resolve().is_relative_to(root)]
    names = source_paths(root, ignore=[*args.ignore_path, *output_paths], snapshot=args.snapshot)
    extra = sorted(set(args.file) | {name for name in names if any(glob_matches(name, pattern) for pattern in args.file_glob)})
    head = collect(root, args.revision, extra, exclude, names=names, ignore=args.ignore_path,
                   allow_new_artifacts=args.run_go_coverage or args.allow_missing_files,
                   explicit_root=args.explicit_root.resolve() if args.explicit_root else None)
    data = {'version': 1, 'collectedAt': now(), 'head': head, 'coverage': {}}
    if args.base_ref or args.base_root:
        base_root = args.base_root.resolve() if args.base_root else root
        rev = (subprocess.check_output(['git', 'rev-parse', args.base_ref], cwd=root, text=True).strip()
               if args.base_ref else args.base_revision)
        base_names = source_paths(base_root, args.base_ref, args.ignore_path)
        base_extra = set(args.file) | {name for name in base_names if any(glob_matches(name, pattern) for pattern in args.file_glob)}
        data['base'] = collect(base_root, rev, base_extra, exclude, args.base_ref, names=base_names,
                               ignore=args.ignore_path, allow_new_artifacts=True)
    exit_code = 0
    if args.coverage:
        mode, rows = coverage_rows(args.coverage)
        meta = json.loads(args.coverage_meta.read_text())
        data['coverage']['head'] = {**meta, 'profile': args.coverage.read_text(), 'mode': mode, 'metric': 'statements', 'packages': rows}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    if args.run_go_coverage:
        exit_code = run_go_coverage(root, args, data, names, exclude, extra)
    args.out.write_text(json.dumps(data, indent=2) + '\n')
    print(f"test evidence: {len(data['head']['files'])} head files; {'paired base' if 'base' in data else 'no base'}; {'coverage recorded' if data['coverage'] else 'coverage not collected'}")
    return exit_code

if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(f'test evidence: {error}', file=sys.stderr)
        raise SystemExit(1)
