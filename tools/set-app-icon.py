"""Replace only a Windows executable's icon resources, preserving other resources.

Uses the Windows resource API; no third-party package is required.
The executable must be closed before installing a changed icon.
"""
import argparse
import ctypes as c
from ctypes import wintypes as w
from pathlib import Path
import os
import shutil
import struct
import tempfile

k32 = c.WinDLL('kernel32', use_last_error=True)
PTR = c.c_void_p
TYPEPROC = c.WINFUNCTYPE(w.BOOL, PTR, PTR, PTR)
NAMEPROC = c.WINFUNCTYPE(w.BOOL, PTR, PTR, PTR, PTR)
LANGPROC = c.WINFUNCTYPE(w.BOOL, PTR, PTR, PTR, w.WORD, PTR)

def api(name, restype, *argtypes):
    fn = getattr(k32, name)
    fn.restype, fn.argtypes = restype, list(argtypes)
    return fn

load_library = api('LoadLibraryExW', PTR, w.LPCWSTR, PTR, w.DWORD)
free_library = api('FreeLibrary', w.BOOL, PTR)
enum_types = api('EnumResourceTypesW', w.BOOL, PTR, TYPEPROC, PTR)
enum_names = api('EnumResourceNamesW', w.BOOL, PTR, PTR, NAMEPROC, PTR)
enum_languages = api('EnumResourceLanguagesW', w.BOOL, PTR, PTR, PTR, LANGPROC, PTR)
find_resource = api('FindResourceExW', PTR, PTR, PTR, PTR, w.WORD)
load_resource = api('LoadResource', PTR, PTR, PTR)
lock_resource = api('LockResource', PTR, PTR)
resource_size = api('SizeofResource', w.DWORD, PTR, PTR)
begin_update = api('BeginUpdateResourceW', PTR, w.LPCWSTR, w.BOOL)
update_resource = api('UpdateResourceW', w.BOOL, PTR, PTR, PTR, w.WORD, PTR, w.DWORD)
end_update = api('EndUpdateResourceW', w.BOOL, PTR, w.BOOL)

def checked(result):
    if not result:
        raise c.WinError(c.get_last_error())
    return result

def resource_name(value):
    return value if value <= 0xffff else c.wstring_at(value)

def pointer(value):
    return PTR(value) if isinstance(value, int) else c.cast(c.c_wchar_p(value), PTR)

def read_resources(executable):
    handle = checked(load_library(str(executable), None, 2))  # Load as data, never execute.
    resources = {}
    try:
        types = []
        @TYPEPROC
        def on_type(_module, kind, _param):
            types.append(resource_name(kind))
            return True
        checked(enum_types(handle, on_type, None))
        for kind in types:
            names = []
            @NAMEPROC
            def on_name(_module, _kind, name, _param):
                names.append(resource_name(name))
                return True
            checked(enum_names(handle, pointer(kind), on_name, None))
            for name in names:
                languages = []
                @LANGPROC
                def on_language(_module, _kind, _name, language, _param):
                    languages.append(language)
                    return True
                checked(enum_languages(handle, pointer(kind), pointer(name), on_language, None))
                for language in languages:
                    resource = checked(find_resource(handle, pointer(kind), pointer(name), language))
                    size = resource_size(handle, resource)
                    address = checked(lock_resource(checked(load_resource(handle, resource))))
                    resources[kind, name, language] = c.string_at(address, size)
    finally:
        checked(free_library(handle))
    return resources

def icon_resources(resources, ico):
    data = ico.read_bytes()
    reserved, kind, count = struct.unpack_from('<HHH', data)
    if reserved or kind != 1 or not count or len(data) < 6 + 16*count:
        raise ValueError('Invalid Windows ICO file.')
    images, entries = {}, []
    for i in range(count):
        width, height, colors, reserved, planes, bits, size, offset = struct.unpack_from('<BBBBHHII', data, 6+16*i)
        if offset < 6+16*count or not size or offset+size > len(data):
            raise ValueError('Invalid ICO image bounds.')
        images[i+1] = data[offset:offset+size]
        entries.append(struct.pack('<BBBBHHIH', width, height, colors, reserved, planes, bits, size, i+1))
    group = struct.pack('<HHH', 0, 1, count) + b''.join(entries)
    group_keys = [key for key in resources if key[0] == 14] or [(14,1,1033)]
    desired = {key: value for key, value in resources.items() if key[0] not in (3,14)}
    for key in group_keys:
        desired[key] = group
    for language in {key[2] for key in group_keys}:
        for name, image in images.items():
            desired[3,name,language] = image
    return desired, count

def write_resources(executable, before, desired):
    handle = checked(begin_update(str(executable), False))
    try:
        for kind, name, language in before.keys() - desired.keys():
            checked(update_resource(handle, pointer(kind), pointer(name), language, None, 0))
        for (kind, name, language), value in desired.items():
            if before.get((kind,name,language)) == value:
                continue
            buffer = c.create_string_buffer(value)
            checked(update_resource(handle, pointer(kind), pointer(name), language, buffer, len(value)))
    except BaseException:
        end_update(handle, True)
        raise
    else:
        checked(end_update(handle, False))

def apply_resources(executable, before, desired, prefix, permission_message=None):
    fd, temporary = tempfile.mkstemp(prefix=prefix, suffix='.exe', dir=executable.parent)
    os.close(fd)
    try:
        shutil.copy2(executable, temporary)
        write_resources(temporary, before, desired)
        if read_resources(temporary) != desired:
            raise RuntimeError('Resource verification failed; executable was not changed.')
        try:
            os.replace(temporary, executable)
        except PermissionError as error:
            if permission_message:
                raise RuntimeError(permission_message) from error
            raise
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('executable', type=Path)
    parser.add_argument('icon', type=Path)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    executable, icon = args.executable.resolve(strict=True), args.icon.resolve(strict=True)
    before = read_resources(executable)
    desired, count = icon_resources(before, icon)
    if before == desired:
        print(f'Icon resources verified: {count} sizes; all icon groups match.')
        return
    if args.check:
        raise SystemExit('Executable icon resources do not match the ICO file.')
    apply_resources(
        executable,
        before,
        desired,
        prefix='icon-update-',
        permission_message='Close the check-in helper before updating its executable icon.',
    )
    print(f'Installed {count} icon sizes; all non-icon resources preserved.')

if __name__ == '__main__':
    main()
