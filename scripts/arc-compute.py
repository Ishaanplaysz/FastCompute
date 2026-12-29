"""One fixed Vulkan dispatch on the lab Arc. No input files or fallback devices."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import struct


def shader():
    # SPIR-V 1.0: 64 invocations per group, data[global_id.x] *= data[global_id.x].
    words = [0x07230203, 0x00010000, 0, 21, 0]

    def op(code, *args):
        words.extend([((len(args) + 1) << 16) | code, *args])

    op(17, 1)                        # Shader
    op(14, 0, 1)                     # Logical GLSL450
    op(15, 5, 14, 0x6e69616d, 0, 6)  # GLCompute main
    op(16, 14, 17, 64, 1, 1)
    op(71, 6, 11, 28)                # GlobalInvocationId
    op(71, 7, 6, 4)                  # ArrayStride
    op(72, 8, 0, 35, 0)              # Offset
    op(71, 8, 3)                     # BufferBlock
    op(71, 10, 34, 0)                # DescriptorSet
    op(71, 10, 33, 0)                # Binding
    op(19, 1)
    op(33, 2, 1)
    op(21, 3, 32, 0)
    op(23, 4, 3, 3)
    op(32, 5, 1, 4)
    op(59, 5, 6, 1)
    op(29, 7, 3)
    op(30, 8, 7)
    op(32, 9, 2, 8)
    op(59, 9, 10, 2)
    op(32, 11, 2, 3)
    op(43, 3, 12, 0)
    op(54, 1, 14, 0, 2)
    op(248, 15)
    op(61, 4, 16, 6)
    op(81, 3, 17, 16, 0)
    op(65, 11, 18, 10, 12, 17)       # &data[i]
    op(61, 3, 19, 18)
    op(132, 3, 20, 19, 19)           # OpIMul
    op(62, 18, 20)
    op(253)
    op(56)
    return bytearray(struct.pack(f'<{len(words)}I', *words))


def dispatch(stack, backend):
    import vulkan as vk

    expected = {'venus': vk.VK_DRIVER_ID_MESA_VENUS, 'dozen': vk.VK_DRIVER_ID_MESA_DOZEN,
                'windows': vk.VK_DRIVER_ID_INTEL_PROPRIETARY_WINDOWS}
    app = vk.VkApplicationInfo(pApplicationName='FastCompute Arc lab', apiVersion=vk.VK_MAKE_VERSION(1, 2, 0))
    inst = vk.vkCreateInstance(vk.VkInstanceCreateInfo(pApplicationInfo=app), None)
    stack.callback(vk.vkDestroyInstance, inst, None)
    devices = vk.vkEnumeratePhysicalDevices(inst)
    if len(devices) != 1:
        raise RuntimeError('Expected one Vulkan device with the selected driver')
    gpu = devices[0]
    driver = vk.VkPhysicalDeviceDriverProperties()
    vk.vkGetPhysicalDeviceProperties2(gpu, vk.VkPhysicalDeviceProperties2(pNext=driver))
    prop = vk.vkGetPhysicalDeviceProperties(gpu)
    if (driver.driverID != expected[backend] or prop.vendorID != 0x8086 or prop.deviceID != 0x7d55
            or prop.deviceType != vk.VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU or 'Arc' not in prop.deviceName):
        raise RuntimeError(f'Expected Arc 8086:7d55 via {backend}, got {prop.deviceName}, driver {driver.driverID}')
    family = next((i for i, p in enumerate(vk.vkGetPhysicalDeviceQueueFamilyProperties(gpu))
                   if p.queueCount and p.queueFlags & vk.VK_QUEUE_COMPUTE_BIT), None)
    if family is None:
        raise RuntimeError('No Vulkan compute queue')
    qc = vk.VkDeviceQueueCreateInfo(queueFamilyIndex=family, queueCount=1, pQueuePriorities=[1.0])
    dev = vk.vkCreateDevice(gpu, vk.VkDeviceCreateInfo(pQueueCreateInfos=[qc]), None)
    stack.callback(vk.vkDestroyDevice, dev, None)
    queue = vk.vkGetDeviceQueue(dev, family, 0)
    # Free device memory after destroying the buffer bound to it.
    memory = stack.enter_context(ExitStack())

    def create(kind, ci):
        obj = getattr(vk, 'vkCreate' + kind)(dev, ci, None)
        stack.callback(getattr(vk, 'vkDestroy' + kind), dev, obj, None)
        return obj

    n = 65536
    values = [(i * 7919 + 23) & 65535 for i in range(n)]
    data = struct.pack(f'<{n}I', *values)
    buf = create('Buffer', vk.VkBufferCreateInfo(size=len(data), usage=vk.VK_BUFFER_USAGE_STORAGE_BUFFER_BIT,
                                                sharingMode=vk.VK_SHARING_MODE_EXCLUSIVE))
    req = vk.vkGetBufferMemoryRequirements(dev, buf)
    flags = vk.VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | vk.VK_MEMORY_PROPERTY_HOST_COHERENT_BIT
    props = vk.vkGetPhysicalDeviceMemoryProperties(gpu)
    index = next(i for i in range(props.memoryTypeCount)
                 if req.memoryTypeBits & (1 << i) and props.memoryTypes[i].propertyFlags & flags == flags)
    mem = vk.vkAllocateMemory(dev, vk.VkMemoryAllocateInfo(allocationSize=req.size, memoryTypeIndex=index), None)
    memory.callback(vk.vkFreeMemory, dev, mem, None)
    vk.vkBindBufferMemory(dev, buf, mem, 0)
    mapped = vk.vkMapMemory(dev, mem, 0, len(data), 0)
    stack.callback(vk.vkUnmapMemory, dev, mem)
    mapped[:] = data
    desc = vk.VK_DESCRIPTOR_TYPE_STORAGE_BUFFER
    binding = vk.VkDescriptorSetLayoutBinding(binding=0, descriptorType=desc, descriptorCount=1,
                                             stageFlags=vk.VK_SHADER_STAGE_COMPUTE_BIT)
    dsl = create('DescriptorSetLayout', vk.VkDescriptorSetLayoutCreateInfo(pBindings=[binding]))
    layout = create('PipelineLayout', vk.VkPipelineLayoutCreateInfo(pSetLayouts=[dsl]))
    size = vk.VkDescriptorPoolSize(type=desc, descriptorCount=1)
    pool = create('DescriptorPool', vk.VkDescriptorPoolCreateInfo(maxSets=1, pPoolSizes=[size]))
    group = vk.vkAllocateDescriptorSets(dev, vk.VkDescriptorSetAllocateInfo(descriptorPool=pool, pSetLayouts=[dsl]))[0]
    buffer_info = vk.VkDescriptorBufferInfo(buffer=buf, offset=0, range=len(data))
    write = vk.VkWriteDescriptorSet(dstSet=group, dstBinding=0, descriptorType=desc, pBufferInfo=[buffer_info])
    vk.vkUpdateDescriptorSets(dev, 1, [write], 0, None)
    code = shader()
    module = create('ShaderModule', vk.VkShaderModuleCreateInfo(codeSize=len(code), pCode=code))
    stage = vk.VkPipelineShaderStageCreateInfo(stage=vk.VK_SHADER_STAGE_COMPUTE_BIT, module=module, pName='main')
    info = vk.VkComputePipelineCreateInfo(stage=stage, layout=layout)
    pipeline = vk.vkCreateComputePipelines(dev, vk.VK_NULL_HANDLE, 1, [info], None)[0]
    stack.callback(vk.vkDestroyPipeline, dev, pipeline, None)
    commands = create('CommandPool', vk.VkCommandPoolCreateInfo(queueFamilyIndex=family))
    alloc = vk.VkCommandBufferAllocateInfo(commandPool=commands, level=vk.VK_COMMAND_BUFFER_LEVEL_PRIMARY, commandBufferCount=1)
    cmd = vk.vkAllocateCommandBuffers(dev, alloc)[0]
    vk.vkBeginCommandBuffer(cmd, vk.VkCommandBufferBeginInfo(flags=vk.VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT))
    vk.vkCmdBindPipeline(cmd, vk.VK_PIPELINE_BIND_POINT_COMPUTE, pipeline)
    vk.vkCmdBindDescriptorSets(cmd, vk.VK_PIPELINE_BIND_POINT_COMPUTE, layout, 0, 1, [group], 0, None)
    vk.vkCmdDispatch(cmd, n // 64, 1, 1)
    barrier = vk.VkMemoryBarrier(srcAccessMask=vk.VK_ACCESS_SHADER_WRITE_BIT, dstAccessMask=vk.VK_ACCESS_HOST_READ_BIT)
    vk.vkCmdPipelineBarrier(cmd, vk.VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, vk.VK_PIPELINE_STAGE_HOST_BIT,
                            0, 1, [barrier], 0, None, 0, None)
    vk.vkEndCommandBuffer(cmd)
    fence = create('Fence', vk.VkFenceCreateInfo())
    stack.callback(vk.vkDeviceWaitIdle, dev)
    vk.vkQueueSubmit(queue, 1, [vk.VkSubmitInfo(pCommandBuffers=[cmd])], fence)
    vk.vkWaitForFences(dev, 1, [fence], vk.VK_TRUE, 10_000_000_000)
    out = mapped[:]
    for i, (v,) in enumerate(struct.iter_unpack('<I', out)):
        if v != values[i] * values[i]:
            raise RuntimeError(f'Wrong GPU result at {i}: {v}')
    return dict(device=prop.deviceName, backend=backend, checked=n, sha256=hashlib.sha256(out).hexdigest())


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('backend', choices=('dozen', 'venus', 'windows'))
    with ExitStack() as resources:
        result = dispatch(resources, parser.parse_args().backend)
    print(json.dumps(result))
