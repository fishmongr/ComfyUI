# Sogni Fast Worker v2.0.2

Make sure you're using the latest version of this installer. You can find the latest downloads here:
- Windows: https://api.sogni.ai/v1/download/worker/windows
- Linux: https://api.sogni.ai/v1/download/worker/linux


Welcome to the public release of **Sogni Fast Worker**! By installing this worker application, you'll be able to contribute high-performance Nvidia GPUs to the Sogni Supernet "Fast" network to maximize token earnings.
The latest version of the documentation can be found at [docs.sogni.ai](https://docs.sogni.ai/sogni-fast-worker/about-sogni-fast-worker).

**By running this worker application, you agree to the** [Sogni Terms of Service & Privacy Policy](https://www.sogni.ai/privacy-policy) **and the Leaderboard rewards** [Terms and Conditions](https://www.sogni.ai/leaderboard).

If you have any issues or questions, reach out via:
- [Sogni Discord](https://discord.com/invite/2JjzA2zrrc)
- Email: app@sogni.ai

---

## Ready to Earn?

Running a Sogni Fast Worker enrolls your account in the Leaderboard program for a share of our SOGNI Airdrop (distributed every 6 weeks), based on your rank on the Fast Worker leaderboard. Please read the [Leaderboard T&Cs](https://www.sogni.ai/leaderboard#tc) for the latest rules.

---

## How Sogni Fast Worker Works

Sogni Fast Worker is a Docker-based application that runs in the background on your Windows or Linux machine. It's designed to be "plug-and-play," so you can start contributing (and earning) with your spare GPU in minutes.

- Run 24/7 on dedicated hardware
- Deploy on cloud compute platforms (like Nosana or Salad.com) that accept Docker images
- Run part-time on a personal gaming PC when idle

---

## Installation

There are currently **four versions** of the Sogni Fast Worker:

1. **Sogni Comfy Worker** (18.93GB image)
   For running Wan 2.2 and LTX-2.3 video generation and the most recent image generation models
   - Supports Wan 2.2 and LTX-2.3 (Text-to-Video, Image-to-Video, Sound-to-Video, Animation workflows)
   - Supports Z-Image Turbo and Qwen Image Edit, with more cutting-edge models on the way
   - Automatic model downloading (100-200GB total models)
   - Best for: Users wanting the latest state-of-the-art video and image models and have very high end GPUs (RTX 5090+)
   - There are a limited number of models that can run on <4090 / 24GB vram in this worker, namely Z-Image Turbo

2. **Sogni Flux Worker** (17.29GB image)
   For running popular Flux Schnell and Chroma image generation models
   - Best for: Users wanting fast setup with a popular image models

3. **Sogni Stable Diffusion Worker** (16.45GB image)
   For running any of 95+ Stable Diffusion models plus advanced Controlnets.
   - Wide variety of models
   - Advanced Controlnets support
   - Requires upwards of 300gb disk space for all models
   - Best for: Users wanting maximum model variety and compatibility

4. **Sogni LLM Worker**
   For running Large Language Model inference
   - Requires 23GB+ VRAM
   - Best for: Users wanting to contribute GPU power for LLM inference

**Which Worker Should You Choose?**
- **Comfy Worker**: If you want cutting-edge video generation (Wan 2.2, LTX-2.3) and modern image models - the future of AI generation
- **Flux Worker**: If you want to focus on a handful of specific popular image models and save disk space
- **Stable Diffusion Worker**: If you want access to a wide variety of legacy SD models and advanced Controlnets
- **LLM Worker**: If you want to run Large Language Model inference (23GB+ VRAM required)

You can switch modes at any time by rerunning the installer.

---

## Supported GPUs

| GPU | VRAM | Status |
|-----|------|--------|
| RTX 5090 | 32GB | ✅ Recommended |
| RTX Pro 6000 | 96GB | ✅ Recommended |
| H100 | 80GB | ✅ Recommended |
| RTX 4090 | 24GB | ✅ Supported |
| RTX 4080 | 16GB | ⚠️ Limited (Image only) |
| RTX 3090 | 24GB | ✅ Supported |
| A100 | 40/80GB | ✅ Supported |

**Note**: Check out the Sogni Fast Worker documentation page and FAQ for a more up-to-date comprehensive list

---

## Prerequisites

1. A free Sogni account (sign up at [app.sogni.ai](https://app.sogni.ai) or use an existing one from Mac/iOS apps).
2. Docker Desktop for Windows or Docker Engine for Linux. Both are free.
3. A system with:
   - **GPU**: Nvidia 4090 or 5090 recommended, see supported GPUs list above
   - **RAM**: At least 40GB
   - **Disk Space**:
     - Comfy Worker: 100-200GB (models download automatically)
     - Flux Worker: 30GB
     - Stable Diffusion Worker: 50-300GB
     - LLM Worker: 30GB+
   - **Internet**: 5-10 Mbps recommended (10+ Mbps for first-time model downloads)
4. **Sogni API Key** + **Sogni Fast Worker NFT** - Get at [nft.sogni.ai](https://nft.sogni.ai)

---

## Quick Start

### Basic Steps

1. **Run the Installer**
   - Windows: Double-click `worker-install.bat`
   - Linux: Run `./worker-install.sh`

   Follow the prompts to:
   - Select your worker type (Comfy / Flux / Stable Diffusion / LLM)
   - Automatically download the latest Sogni Fast Worker client
   - Automatically download necessary models (based on your choices)
   - Connect to the Sogni Supernet network
   - Wait for incoming generation jobs

### Windows

1. **Install Docker Desktop**: [Download](https://www.docker.com/products/docker-desktop/)
2. **Extract** the installer zip
3. **Double-click** `worker-install.bat`
4. Follow the prompts to select worker type and enter credentials
5. **Double-click** `worker-start.bat` to begin

The Windows installer registers a per-user **Sogni Fast Worker Startup** task.
After Windows sign-in, the task waits for Docker Desktop, runs a pull-aware
worker start, and verifies that the background updater is running. Docker's
`unless-stopped` policy remains enabled as a fallback while Docker Desktop is
coming online. If `worker-stop.bat` was used intentionally, a local stop marker
suppresses automatic startup until `worker-start.bat` is run again.

Installer upgrades run the idempotent `worker-setup.bat` gate immediately after
replacing the files. Required Windows changes therefore apply without rerunning
`worker-install.bat`; a later manual `worker-start.bat` also repairs the setup
and refuses to start if a required migration cannot complete.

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
| — | `./worker-restart.sh` | Preflight and recreate worker container(s) |
| `worker-debug.bat` | `./worker-debug.sh` | View logs |
| `worker-uninstall.bat` | `./worker-uninstall.sh` | Uninstall |

On Windows, every installer update and manual start also repairs the scheduled
startup task. The uninstaller removes that task before removing containers.

---

## Data Storage

The worker uses two persistent folders:

| Folder | Purpose | Size |
|--------|---------|------|
| `data/` | Config and cache (huggingface, torch) | ~5GB |
| `data-models/` | Downloaded models and custom node assets | 50-200GB (varies by worker type) |

Models are downloaded automatically on first run based on your selected worker type.

**To use existing models**: Edit `docker-compose.yaml` and change the volume paths:
```yaml
volumes:
  - /path/to/your/cache:/data
  - /path/to/your/models:/data-models
```

---

## Troubleshooting

### Worker Status

Monitor your worker at: https://dashboard.sogni.ai/fast-workers

### View Logs

```bash
# Windows
worker-debug.bat

# Linux
./worker-debug.sh
```

### Common Issues

**Rootless Docker UID/GID Errors**
If you see errors like `failed to register layer: failed to Lchown ... invalid argument`:
- The installer will automatically detect rootless Docker and offer to expand subordinate ID ranges
- Follow the prompts to expand `/etc/subuid` and `/etc/subgid` ranges
- Alternatively, switch to rootful Docker for easier setup (recommended)

**Which Worker Should I Run?**
- Choose **Comfy Worker** for the latest AI generation technology including Wan 2.2 video and modern image models
- Choose **Flux Worker** for fast image generation with minimal setup
- Choose **Stable Diffusion Worker** for maximum image model variety and legacy Controlnet support
- Choose **LLM Worker** for Large Language Model inference (23GB+ VRAM)

**Docker GPU Not Detected**
- Ensure NVIDIA Container Toolkit is installed
- Restart Docker after installing
- Run: `docker run --rm --gpus all nvidia/cuda:12.8.0-base-ubuntu22.04 nvidia-smi`

**Slow First Run**
First run may take 10-30 minutes to download models (varies by worker type). Subsequent starts are much faster. The worker will connect to the network and wait for jobs as soon as it has downloaded its first full model.

---

## Installing Docker for Windows

Follow Docker's official documentation: [Install Docker Desktop on Windows](https://docs.docker.com/desktop/install/windows-install/).

---

## Installing Docker on Ubuntu / POP_OS!

Below is a summary of the commands you need to install Docker on Ubuntu (and POP_OS!, which is Ubuntu-based). Refer to Docker's official [Install Docker Engine on Ubuntu](https://docs.docker.com/engine/install/ubuntu/) documentation for more details.

1. **Uninstall Old Versions**
   ```bash
   sudo apt-get remove docker docker-engine docker.io containerd runc
   ```
2. **Update Package Index**:
   ```bash
   sudo apt-get update
   ```
3. **Install Dependencies**:
   ```bash
   sudo apt-get install \
       ca-certificates \
       curl \
       gnupg \
       lsb-release
   ```
4. **Add Docker's GPG Key**:
   ```bash
   sudo mkdir -p /etc/apt/keyrings
   curl -fsSL https://download.docker.com/linux/ubuntu/gpg | \
       sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
   ```
5. **Add Docker Repository**:
   ```bash
   echo \
     "deb [arch=$(dpkg --print-architecture) \
     signed-by=/etc/apt/keyrings/docker.gpg] \
     https://download.docker.com/linux/ubuntu \
     $(lsb_release -cs) stable" | \
     sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
   ```
6. **Update Package Index Again**:
   ```bash
   sudo apt-get update
   ```
7. **Install Docker**:
   ```bash
   sudo apt-get install docker-ce docker-ce-cli containerd.io \
       docker-buildx-plugin docker-compose-plugin
   ```
8. **Verify Installation**:
   ```bash
   sudo docker run hello-world
   ```
9. **Optional: Manage Docker as Non-Root**:
   ```bash
   sudo usermod -aG docker $USER
   ```
   Log out and back in for the change to take effect, then test:
   ```bash
   docker run hello-world
   ```

---

## **Additional Resources**

- **Docker Documentation:** [Install Docker Engine on Ubuntu](https://docs.docker.com/engine/install/ubuntu/)
- **NVIDIA Container Toolkit:** [Installation Guide](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)

### Nvidia Container Toolkit setup for linux

The NVIDIA Container Toolkit allows you to run GPU-accelerated containers using Docker and other container runtimes on Linux. It provides the necessary components to enable CUDA and NVIDIA drivers inside containers, so applications can leverage GPU acceleration.

To install:

1. `curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey |sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg \
   && curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list \
   && sudo apt-get update`
2. `sudo apt-get install -y nvidia-container-toolkit`
3. `sudo nvidia-ctk runtime configure --runtime=docker`
4. `sudo systemctl restart docker`

---

### Running on Multiple GPUs

For machines with multiple GPUs multiple copies of the Fast Worker can run as independent Docker Image Instances. Run the setup script to generate a separate .env setup file for each and build a docker-compose-generated.yaml file that will be used to run all instances at the same time. You can view the latest instructions [here](https://docs.sogni.ai/sogni-fast-worker/sogni-fast-worker-advanced-configuration#running-fast-worker-on-a-machine-with-multiple-gpus)

Please note that each GPU requires at least 30gb of ram to allocate and each GPU needs to be configured with a separate Fast Worker NFT for authentication.

Here are the Linux/WSL TLDR steps:
1. Run `./worker-generator.sh` to generate the multi-GPU configuration.
2. Open each generated `.envN` file, starting with `.env0` and `.env1`, and supply the account API Key and NFT Token ID for each. Multiple workers can use the same account/API Key, but every worker requires its own NFT Token ID.
3. Run all workers with the same lifecycle commands used by a single-GPU installation:
   ```bash
   ./worker-start.sh
   ./worker-stop.sh
   ./worker-restart.sh
   ./worker-debug.sh
   ```

The lifecycle scripts automatically prefer `docker-compose-generated.yml` when it exists. Use `--compose-file <path>` only when deliberately managing a different Compose configuration. `./worker-start.sh --no-update` starts from the locally available image without pulling.

Rerunning `./worker-install.sh` detects an existing generated multi-GPU installation before entering the single-GPU setup flow. It validates the worker services, image, `.envN` files, GPU indices/count, and unique NFT tokens, then offers to reuse the installation without rewriting Compose files, credentials, models, or data directories. Use `./worker-install.sh --yes` for a validation-only rerun that never starts or restarts production workers.

For offline installer-package validation, `./check-installer-update.sh --dry-run-archive <package.tar.gz>` verifies the archive and protected-state rules without changing files. `--apply-archive <package.tar.gz>` applies a validated package transactionally while preserving installation-specific Compose settings, generated multi-GPU topology, credentials, models, and data. Narrow managed Compose migrations may add required runtime capabilities to supported Sogni Comfy worker services; each changed file is validated and rolled back on failure. On Windows the same managed migration runs from `worker-image-selector.ps1` each time the lifecycle reconciles the Compose configuration (for example on every `worker-start.bat`).

### Running on Distributed GPU Cloud Platforms

Don't have your own local Nvidia box to run Sogni Fast Worker with? Sogni Fast Worker is also designed to be deployable to any cloud GPU rental service which supports loading custom Docker images. Nosana.com and Salad.com integrations have been well tested. Your mileage may vary with other platforms.

View the latest instructions [here](https://docs.sogni.ai/sogni-fast-worker/running-sogni-fast-worker-remotely)

---

## Uninstalling Sogni Fast Worker (╯° · °)╯︵ ┻━┻

To uninstall the Sogni Fast Worker, run `worker-uninstall.sh` (Linux) or `worker-uninstall.bat` (Windows).
This will:
   - Stopped all Sogni Docker containers
   - Removed Sogni Docker images

You may then:
   - double-click worker-start.bat to start the worker again ┬─┬ノ( º _ ºノ)
   - Uninstall Docker Desktop if you no longer need it.
   - Delete the Sogni Fast Worker folder if you wish.
   - Reach out to our helpful humans at app@sogni.ai for feedback or support (⌐⊙_⊙)

---

## Troubleshooting

If you encounter any issues with your Sogni Fast Worker, here are some steps to help diagnose and resolve common problems:

### Quick Diagnostics

1. **Check Worker Status**
   Visit [dashboard.sogni.ai/fast-workers](https://dashboard.sogni.ai/fast-workers) to see:
   - Connection status
   - Daily and lifetime jobs completed
   - Tokens earned
   - Performance metrics

2. **View Live Logs**
   - **Windows**: Double-click `worker-debug.bat`
   - **Linux**: Run `./worker-debug.sh`

The Fast Worker FAQ is updated frequently with helpful information, view it [here](https://docs.sogni.ai/sogni-fast-worker/fast-worker-faq).

---

## Disclaimer

Docker containers run in an isolated environment, separate from your host OS and other containers. While the Sogni Fast Worker is designed with safety in mind, AI generation (especially video) is computationally intensive. Ensure adequate cooling and power for extended GPU usage.

**Sogni Fast Worker is beta software**, provided "as is" without any warranty. We have tested it thoroughly (and run it on our own nodes for months), but you assume responsibility for monitoring your system's health. There is **no guarantee** of earnings or that operational costs will be fully offset. Factors such as hardware, internet speed, and market conditions affect performance and rewards.

If you have concerns or questions, reach out to **app@sogni.ai**.

For further support:
- [Discord Community](https://discord.com/invite/2JjzA2zrrc)
- [Sogni Documentation](https://docs.sogni.ai)

Thank you for being part of Sogni!

*Last updated: December 2025*
