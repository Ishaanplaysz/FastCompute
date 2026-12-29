"""Check a single Arc device and context via Azure Linux 6.6 x86_64 DXG. No GPU jobs."""
from array import array
import os
from struct import pack, unpack_from


def check_context(call, adapter, query):
    # As in Microsoft's libdxgtest: node 0, physical adapter 0, CDD, no private data.
    stage = 'caps'
    device = context = 0
    try:
        caps, = query(70, 1)  # KMTQAITYPE_WDDM_2_7_CAPS.HwSchEnabled
        flags = 0x10 if caps & 2 else 0  # HwQueueSupported; never disable the GPU timeout.
        stage = 'device'
        create = bytearray(pack('<I60x', adapter))
        call(0xc0404702, create)  # LX_DXCREATEDEVICE
        device, = unpack_from('<I', create, 12)
        if not device:
            return 'no-device'
        stage = 'context'
        create = bytearray(pack('<IIII12xI8x', device, 0, 1, flags, 2))
        call(0xc0284704, create)  # LX_DXCREATECONTEXTVIRTUAL
        context, = unpack_from('<I', create, 32)
        if not context:
            return 'no-context'
        stage = 'state'
        state = bytearray(pack('<II48x', device, 1))  # D3DKMT_DEVICESTATE_EXECUTION
        call(0xc038470e, state)
        value, = unpack_from('<I', state, 8)
        return 'active' if value == 1 else f'state-{value}'
    except OSError as error:
        return f'{stage}-error-{error.errno}'
    finally:
        # A release error must invalidate even an otherwise successful check.
        try:
            if context:
                call(0xc0044705, bytearray(pack('<I', context)))  # LX_DXDESTROYCONTEXT
        finally:
            if device:
                call(0xc0044719, bytearray(pack('<I', device)))  # LX_DXDESTROYDEVICE


def inspect_adapter(fd, ioctl):
    def call(code, data):
        if ioctl(fd, code, data) != 0:
            raise ValueError('DXG did not return success')

    # misc/d3dkmthk.h: LX_DXENUMADAPTERS2, 64 entries maximum, 5 uint32s per entry.
    adapters = array('I', [0]) * (64 * 5)
    request = bytearray(pack('<IIQ', 64, 0, adapters.buffer_info()[0]))
    call(0xc0104714, request)
    count, = unpack_from('<I', request)
    if count > 64:
        raise ValueError('DXG returned an invalid adapter count')
    handles = adapters[:count * 5:5]
    try:
        if count != 1:
            return f'count-{count}'

        def query(kind, words):
            # LX_DXQUERYADAPTERINFO: the first ID word selects physical adapter zero.
            result = array('I', [0]) * words
            call(0xc0184709, bytearray(pack('<IIQI4x', handles[0], kind, result.buffer_info()[0], words * 4)))
            return result

        flags, = query(15, 1)  # KMTQAITYPE_ADAPTERTYPE
        _, vendor, device, *_ = query(31, 7)  # KMTQAITYPE_PHYSICALADAPTERDEVICEIDS
        result = f'id-{vendor:08x}-{device:08x}-{flags:08x}'
        if (vendor, device) == (0x8086, 0x7d55) and flags & 0x885 == 0x81:
            result += ':' + check_context(call, handles[0], query)
        return result
    finally:
        for handle in handles:
            call(0xc0044715, bytearray(pack('<I', handle)))  # LX_DXCLOSEADAPTER


if __name__ == '__main__':
    from fcntl import ioctl

    try:
        fd = os.open('/dev/dxg', os.O_RDWR)
    except OSError as error:
        print(f'open-{error.errno}')
    else:
        try:
            print(inspect_adapter(fd, ioctl))
        except OSError as error:
            print(f'ioctl-{error.errno}')
        finally:
            os.close(fd)
