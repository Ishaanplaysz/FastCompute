"""FastCompute's fixed Cycles preview. No user files or Python programs are loaded."""
import base64
import json
import struct
import sys
import time

import bpy


def render():
    request = json.loads(sys.stdin.buffer.readline())
    prefs = bpy.context.preferences.addons['cycles'].preferences
    chosen = None
    for backend in ('CUDA', 'ONEAPI'):
        if request['backend'] not in ('auto', backend):
            continue
        devices = prefs.get_devices_for_type(backend)
        chosen = next((d for d in devices if d.type == backend and
                       (not request['device'] or d.id == request['device'])), None)
        if chosen:
            break
    if not chosen:
        return {'error': 'no-device'}
    prefs.compute_device_type = backend
    for device in prefs.devices:
        device.use = device.id == chosen.id and device.type == backend
    if not prefs.has_active_device():
        return {'error': 'no-device'}

    scene = bpy.context.scene
    for obj in list(scene.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    camera = bpy.data.cameras.new('Camera')
    scene.camera = bpy.data.objects.new('Camera', camera)
    scene.collection.objects.link(scene.camera)
    data = base64.b64decode(request['mesh'], validate=True)
    camera.angle = struct.unpack_from('<f', data)[0]
    camera.clip_start = 0.01
    camera.clip_end = 100000

    vertices, faces, colors = [], [], []
    for tri in struct.iter_unpack('<12f', data[4:]):
        i = len(vertices)
        vertices.extend((tri[:3], tri[3:6], tri[6:9]))
        faces.append((i, i + 1, i + 2))
        colors.extend((*tri[9:], 1.0) * 3)
    mesh = bpy.data.meshes.new('Preview')
    mesh.from_pydata(vertices, [], faces)
    attr = mesh.color_attributes.new(name='Paint', type='FLOAT_COLOR', domain='CORNER')
    attr.data.foreach_set('color', colors)
    material = bpy.data.materials.new('Paint')
    material.use_nodes = True
    nodes = material.node_tree.nodes
    color = nodes.new('ShaderNodeVertexColor')
    color.layer_name = 'Paint'
    material.node_tree.links.new(color.outputs['Color'], nodes.get('Principled BSDF').inputs['Base Color'])
    mesh.materials.append(material)
    scene.collection.objects.link(bpy.data.objects.new('Preview', mesh))

    sun = bpy.data.lights.new('Key', 'SUN')
    sun.energy = 3.5
    light = bpy.data.objects.new('Key', sun)
    light.rotation_euler = (-0.65, -0.45, 0.0)
    scene.collection.objects.link(light)
    scene.world.node_tree.nodes.get('Background').inputs['Color'].default_value = (0.2, 0.24, 0.32, 1)
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'GPU'
    scene.cycles.samples = 16
    scene.cycles.max_bounces = 4
    scene.cycles.use_denoising = False
    scene.render.resolution_percentage = 100
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGB'
    scene.render.filepath = request['output']
    start = time.monotonic()
    if 'FINISHED' not in bpy.ops.render.render(write_still=True):
        return {'error': 'render'}
    return {'backend': backend, 'name': chosen.name, 'id': chosen.id, 'gpuSeconds': time.monotonic() - start}


print('FC_CYCLES:' + json.dumps(render()), flush=True)
