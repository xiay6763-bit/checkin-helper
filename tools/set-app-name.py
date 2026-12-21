"""Update Windows product naming while preserving icons and other PE resources."""
import argparse
from pathlib import Path
import runpy
import struct

resource_api = runpy.run_path(str(Path(__file__).with_name('set-app-icon.py')))
read_resources = resource_api['read_resources']
apply_resources = resource_api['apply_resources']

def aligned(value):
    return (value + 3) & ~3

def parse_block(data, offset=0):
    length, value_length, kind = struct.unpack_from('<HHH', data, offset)
    end = offset + length
    if length < 6 or end > len(data):
        raise ValueError('Invalid version resource block.')
    key_start = key_end = offset + 6
    while key_end + 2 <= end and data[key_end:key_end+2] != b'\0\0':
        key_end += 2
    if key_end + 2 > end:
        raise ValueError('Unterminated version resource key.')
    key = data[key_start:key_end].decode('utf-16le')
    value_start = aligned(key_end + 2)
    value_end = value_start + value_length * (2 if kind == 1 else 1)
    if value_end > end:
        raise ValueError('Invalid version resource value.')
    children, cursor = [], aligned(value_end)
    while cursor + 6 <= end:
        child, next_cursor = parse_block(data, cursor)
        children.append(child)
        cursor = aligned(next_cursor)
    return {'key':key,'kind':kind,'value':data[value_start:value_end],'children':children}, end

def encode_block(node):
    value = node['value']
    value_length = len(value) // (2 if node['kind'] == 1 else 1)
    data = bytearray(struct.pack('<HHH',0,value_length,node['kind']))
    data.extend((node['key']+'\0').encode('utf-16le'))
    data.extend(b'\0' * (aligned(len(data))-len(data)))
    data.extend(value)
    for child in node['children']:
        data.extend(b'\0' * (aligned(len(data))-len(data)))
        data.extend(encode_block(child))
    struct.pack_into('<H',data,0,len(data))
    return bytes(data)

def rename_strings(node, values):
    if node['key'] == 'StringFileInfo':
        for table in node['children']:
            by_name = {child['key']:child for child in table['children']}
            for key, value in values.items():
                encoded = (value+'\0').encode('utf-16le')
                if key in by_name:
                    by_name[key]['value'] = encoded
                    by_name[key]['kind'] = 1
                else:
                    table['children'].append({'key':key,'kind':1,'value':encoded,'children':[]})
    for child in node['children']:
        rename_strings(child,values)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('executable',type=Path)
    parser.add_argument('name')
    parser.add_argument('--version',help='Application version, such as 1.6.4.')
    parser.add_argument('--check',action='store_true')
    args = parser.parse_args()
    version_parts = None
    if args.version:
        parts = args.version.split('.')
        if not 3 <= len(parts) <= 4 or any(not part.isdecimal() or int(part) > 65535 for part in parts):
            parser.error('--version must contain three or four numbers between 0 and 65535.')
        version_parts = [int(part) for part in parts] + [0] * (4-len(parts))
    executable = args.executable.resolve(strict=True)
    before = read_resources(executable)
    desired = dict(before)
    version_keys = [key for key in before if key[0] == 16]
    if not version_keys:
        raise RuntimeError('Executable has no version resource.')
    for key in version_keys:
        root, _ = parse_block(before[key])
        values = {'FileDescription':args.name,'ProductName':args.name,
                  'InternalName':args.name,'OriginalFilename':args.name+'.exe'}
        if version_parts:
            values.update(FileVersion='.'.join(map(str,version_parts)),ProductVersion=args.version)
            fixed = bytearray(root['value'])
            if len(fixed) != 52 or struct.unpack_from('<I',fixed)[0] != 0xfeef04bd:
                raise ValueError('Invalid fixed version information.')
            high = (version_parts[0] << 16) | version_parts[1]
            low = (version_parts[2] << 16) | version_parts[3]
            struct.pack_into('<IIII',fixed,8,high,low,high,low)
            root['value'] = bytes(fixed)
        rename_strings(root,values)
        desired[key] = encode_block(root)
    if before == desired:
        print('Product name verified; icons and other resources preserved.')
        return
    if args.check:
        raise SystemExit('Executable product name does not match.')
    apply_resources(executable, before, desired, prefix='name-update-')
    print('Product name updated; icons and other resources preserved.')

if __name__ == '__main__':
    main()
