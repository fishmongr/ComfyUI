# Sogni Comfy Worker v1.0.0

Welcome to the **Sogni Comfy Worker** for Wan 2.2 video generation! This worker allows you to contribute GPU power to the Sogni Supernet "Fast" network and earn tokens.

**Latest downloads:**
- Windows: https://api.sogni.ai/v1/download/worker/comfy/windows
- Linux: https://api.sogni.ai/v1/download/worker/comfy/linux

**Documentation:** https://docs.sogni.ai/sogni-comfy-worker

---

## Features

- **Wan 2.2 Video Generation**: Text-to-Video, Image-to-Video, Sound-to-Video, and Animation workflows
- **Auto-GPU Detection**: Automatically configures optimal settings for your GPU
- **Persistent Storage**: Models download once and persist between restarts
- **Auto-Updates**: Automatically pulls latest Docker images
- **Multi-GPU Support**: Run multiple workers on multi-GPU systems

---

## Supported GPUs

| GPU | VRAM | Status |
|-----|------|--------|
| RTX 5090 | 32GB | ✅ Recommended |
| RTX Pro 6000 | 96GB | ✅ Recommended |
| H100 | 80GB | ✅ Recommended |
| H200 | 141GB | ✅ Recommended |
| B100 | 180GB | ✅ Supported |
| B200 | 192GB | ✅ Supported |
| RTX 4090 | 24GB | ✅ Supported |
| RTX 4080 | 16GB | ⚠️ Limited |
| A100 | 40/80GB | ✅ Supported |

---

## Prerequisites

1. **Sogni Account**: Sign up at [app.sogni.ai](https://app.sogni.ai)
2. **Docker Desktop** (Windows) or **Docker Engine** (Linux)
3. **NVIDIA GPU** with latest drivers
4. **System Requirements**:
   - GPU: See supported list above
   - RAM: 40GB minimum
   - Disk: 100GB+ free space (for models)
   - Internet: 10 Mbps+ recommended

5. **Sogni API Key + NFT Token**: Get at [nft.sogni.ai](https://nft.sogni.ai)

---

## Quick Start

### Windows

1. **Install Docker Desktop**: [Download](https://www.docker.com/products/docker-desktop/)
2. **Extract** the installer zip
3. **Double-click** `worker-install.bat`
4. Follow the prompts to enter your API credentials
5. **Double-click** `worker-start.bat` to begin

### Linux

1. **Install Docker Engine**: [Instructions](https://docs.docker.com/engine/install/)
2. **Install NVIDIA Container Toolkit**: [Instructions](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)
3. **Extract** the installer
4. Run:
   ```bash
   chmod +x *.sh
   ./worker-install.sh
   ./worker-start.sh
   ```

---

## Commands

| Windows | Linux | Description |
|---------|-------|-------------|
| `worker-install.bat` | `./worker-install.sh` | First-time setup |
| `worker-start.bat` | `./worker-start.sh` | Start worker |
| `worker-stop.bat` | `./worker-stop.sh` | Stop worker |
| `worker-debug.bat` | `./worker-debug.sh` | View logs |
| `worker-uninstall.bat` | `./worker-uninstall.sh` | Uninstall |

---

## Data Storage

The worker uses two persistent folders (named `comfy-*` to avoid conflicts with other Sogni workers):

| Folder | Purpose | Size |
|--------|---------|------|
| `comfy-data/` | Config and cache (huggingface, torch) | ~5GB |
| `comfy-data-models/` | Downloaded models and custom node assets | 50GB+ |

Models are downloaded automatically from the Sogni API on first run.

**To use existing models**: Edit `docker-compose.yaml` and change the volume paths:
```yaml
volumes:
  - /path/to/your/cache:/data
  - /path/to/your/models:/data-models
```

---

## Troubleshooting

### Worker Status

Monitor your worker at: https://nft.sogni.ai/analytics

### View Logs

```bash
# Windows
worker-debug.bat

# Linux
./worker-debug.sh
```

### Common Issues

**RTX 5090 OOM Errors**
The RTX 5090 has known issues with `--highvram` flag due to pinned memory incompatibility. The worker automatically uses `--normalvram` with `--disable-pinned-memory` for Blackwell GPUs.

**Docker GPU Not Detected**
- Ensure NVIDIA Container Toolkit is installed
- Restart Docker after installing
- Run: `docker run --rm --gpus all nvidia/cuda:12.8.0-base-ubuntu22.04 nvidia-smi`

**Slow First Run**
First run may take 10-30 minutes to download models. Subsequent starts are much faster.

---

## Multi-GPU Setup

For systems with multiple GPUs, create separate `.env` files:

1. Copy `.env` to `.env1`, `.env2`, etc.
2. Set different `NFT_TOKEN_ID` for each (same `API_KEY` is OK)
3. Create `docker-compose-multi.yaml`:
   ```yaml
   services:
     worker1:
       extends:
         file: docker-compose.yaml
         service: comfy-worker
       env_file: .env1
       environment:
         - STARTUP_DELAY=0
       deploy:
         resources:
           reservations:
             devices:
               - driver: nvidia
                 device_ids: ['0']
                 capabilities: [gpu]
     worker2:
       extends:
         file: docker-compose.yaml
         service: comfy-worker
       env_file: .env2
       environment:
         - STARTUP_DELAY=30
       deploy:
         resources:
           reservations:
             devices:
               - driver: nvidia
                 device_ids: ['1']
                 capabilities: [gpu]
   ```

4. Run: `docker compose -f docker-compose-multi.yaml up -d`

---

## Support

- **Discord**: https://discord.com/invite/2JjzA2zrrc
- **Email**: app@sogni.ai
- **Documentation**: https://docs.sogni.ai

---

## Disclaimer

Sogni Comfy Worker is beta software. AI video generation is computationally intensive - ensure adequate cooling and power. There is no guarantee of earnings.

By running this worker, you agree to the [Sogni Terms of Service](https://www.sogni.ai/privacy-policy).

*Last updated: December 2025*


