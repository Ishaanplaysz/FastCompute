# Programs started from an SSH login use this PC's graphics card too, see fc-gpu-mount.
if [ -r /run/fc-gpu/env ]; then
	while IFS= read -r fc_gpu_setting; do export "$fc_gpu_setting"; done </run/fc-gpu/env
	unset fc_gpu_setting
fi