"""Read Go workspace metadata and locate modules in a source snapshot."""
import json
import os
from pathlib import Path
import subprocess


def workspace(root):
    path = root / 'go.work'
    if not path.is_file():
        return None
    return read_config(root, 'work', path)


def read_config(root, kind, path):
    result = subprocess.run(
        ['go', kind, 'edit', '-json', str(path)], cwd=root, capture_output=True,
        text=True, env={**os.environ, 'GOWORK': 'off', 'GOTOOLCHAIN': 'local'},
    )
    if result.returncode:
        raise ValueError(f'Cannot read {path}: {result.stderr.strip()}')
    return json.loads(result.stdout)


def validate_module_replacements(root, members, config):
    overrides = {entry['Old']['Path'] for entry in (config or {}).get('Replace') or []
                 if not entry['Old'].get('Version')}
    overridden_versions = {(entry['Old']['Path'], entry['Old'].get('Version'))
                           for entry in (config or {}).get('Replace') or []}
    for member in members:
        manifest = member / 'go.mod'
        if not manifest.is_file():
            raise ValueError(f'No go.mod at {member.relative_to(root)}')
        for entry in read_config(member, 'mod', manifest).get('Replace') or []:
            old, new = entry['Old'], entry['New']
            if new.get('Version') or old['Path'] in overrides or (old['Path'], old.get('Version')) in overridden_versions:
                continue
            path = Path(new['Path'])
            if path.is_absolute() or not (member / path).resolve().is_relative_to(root):
                raise ValueError(f'Go module replacement {path} in {manifest.relative_to(root)} cannot be relocated; import coverage from the project runner')


def local_path(root, original, path):
    path = Path(path)
    if path.is_absolute():
        if not path.is_relative_to(original):
            return None
        path = path.relative_to(original)
    resolved = (root / path).resolve()
    return resolved if resolved.is_relative_to(root) else None


def modules(root, config, original=None, require_all=False):
    if config is None:
        return [root]
    paths = set()
    for entry in config.get('Use') or []:
        raw = entry['DiskPath']
        path = local_path(root, original or root, raw)
        if path is None:
            if require_all:
                raise ValueError(f'Go workspace module {raw} is outside the snapshot; import coverage from the project runner')
            continue
        if not (path / 'go.mod').is_file():
            raise ValueError(f'Go workspace module {raw} has no go.mod in the snapshot')
        paths.add(path)
    if not paths:
        raise ValueError('No Go workspace modules inside the snapshot')
    return sorted(paths)


def coverage_workspace(root, original, config, env):
    if config is None:
        return 'off'
    work = root / 'go.work'
    edits = []
    for entry in config.get('Use') or []:
        raw = entry['DiskPath']
        if Path(raw).is_absolute():
            path = local_path(root, original, raw)
            edits.extend([f'-dropuse={raw}', f'-use={path}'])
    for entry in config.get('Replace') or []:
        old, new = entry['Old'], entry['New']
        if new.get('Version'):
            continue
        raw = new['Path']
        path = local_path(root, original, raw)
        if path is None:
            raise ValueError(f'Go workspace replacement {raw} is outside the snapshot; import coverage from the project runner')
        if Path(raw).is_absolute():
            key = old['Path'] + ('@' + old['Version'] if old.get('Version') else '')
            edits.append(f'-replace={key}={path}')
    if edits:
        # Keep the original go.work available for source verification.
        work = root / '.appedia-coverage.work'
        with work.open('xb') as copy:
            copy.write((root / 'go.work').read_bytes())
        subprocess.run(['go', 'work', 'edit', *edits, str(work)], cwd=root,
                       env={**env, 'GOWORK': 'off'}, check=True)
    return str(work)
