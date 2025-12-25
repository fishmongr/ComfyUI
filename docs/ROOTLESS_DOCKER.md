# Rootless Docker Support

## Overview

As of December 2024, Sogni Fast Worker images are fully compatible with rootless Docker. This document explains the compatibility improvements and how to resolve any issues.

## What is Rootless Docker?

Rootless Docker allows running Docker containers without root privileges, improving security by isolating the Docker daemon and containers from the host system's root user.

## Compatibility Improvements

### Image-Level Fixes (Dockerfile)

The Docker images now normalize all file ownership to `root:root` during the build process. This prevents UID/GID mapping errors that occur when npm packages contain files with arbitrary UIDs from upstream tarballs.

**What we fixed:**
- All `node_modules` files are normalized to `root:root` ownership after `npm ci`
- File permissions are standardized (644 for files, 755 for directories)
- This applies after both initial install and dev dependency pruning

### Installer-Level Fixes (worker-install.sh)

The installer now:
1. **Detects rootless Docker** automatically
2. **Checks subordinate ID ranges** in `/etc/subuid` and `/etc/subgid`
3. **Offers to expand ranges** if they're insufficient (< 1,300,000 UIDs/GIDs)
4. **Handles the expansion automatically** with user consent

## Using Rootless Docker

### Automatic Setup (Recommended)

Simply run the installer - it will handle everything:

```bash
./worker-install.sh
```

If rootless Docker is detected and ranges need expansion, you'll see:

```
[INFO] Detected rootless Docker installation
[INFO] Checking rootless Docker subordinate ID ranges...
[WARN] Subordinate UID range is too small for rootless Docker compatibility
[WARN] Current range: 100000:65536
[WARN] Required range: at least 1300000 UIDs
Would you like to expand the range now? (requires sudo) (Y/N):
```

Choose `Y` and the installer will:
- Stop Docker
- Backup your current `/etc/subuid` and `/etc/subgid`
- Expand the ranges
- Restart Docker
- Continue with installation

### Manual Setup

If you prefer to expand ranges manually:

1. **Stop rootless Docker:**
   ```bash
   systemctl --user stop docker
   ```

2. **Check current ranges:**
   ```bash
   grep $USER /etc/subuid
   grep $USER /etc/subgid
   ```

3. **Backup files:**
   ```bash
   sudo cp /etc/subuid /etc/subuid.backup
   sudo cp /etc/subgid /etc/subgid.backup
   ```

4. **Edit files (requires sudo):**
   ```bash
   sudo nano /etc/subuid
   sudo nano /etc/subgid
   ```

   Change entries from:
   ```
   username:100000:65536
   ```
   
   To:
   ```
   username:100000:1200000
   ```

   This gives you a range from 100000 to 1,300,000.

5. **Restart Docker:**
   ```bash
   systemctl --user start docker
   ```

6. **Verify:**
   ```bash
   docker info | grep -i rootless
   ```

## Why This Range?

npm packages from the registry can contain files with arbitrary UIDs/GIDs preserved from the original build environment. The `@tensorflow/tfjs-node` package (and others) often contain files with UIDs over 1,000,000.

The default rootless Docker range (65,536 subordinate IDs) is insufficient. We require at least 1,300,000 to accommodate these high UIDs/GIDs.

## Troubleshooting

### Error: "failed to register layer: failed to Lchown"

**Cause:** Subordinate UID/GID range too small

**Solution:**
1. Run `./worker-install.sh` and follow the automatic expansion prompts, OR
2. Manually expand ranges as shown above, OR
3. Switch to rootful Docker (see below)

### Error After Expanding Ranges

If you still get errors after expanding:

1. **Remove any partial images:**
   ```bash
   docker rmi sogni/comfy-worker:latest
   docker system prune -a
   ```

2. **Pull fresh:**
   ```bash
   docker pull sogni/comfy-worker:latest
   ```

3. **Verify Docker restarted properly:**
   ```bash
   systemctl --user status docker
   ```

### Switching to Rootful Docker

If rootless Docker causes persistent issues, you can switch to rootful:

1. **Uninstall rootless Docker:**
   ```bash
   dockerd-rootless-uninstall.sh
   systemctl --user stop docker
   systemctl --user disable docker
   ```

2. **Install rootful Docker:**
   ```bash
   # Ubuntu/Debian
   sudo apt-get update
   sudo apt-get install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
   ```

3. **Enable and start:**
   ```bash
   sudo systemctl enable docker
   sudo systemctl start docker
   ```

4. **Add user to docker group (optional):**
   ```bash
   sudo usermod -aG docker $USER
   ```
   Log out and back in for this to take effect.

5. **Configure NVIDIA Container Toolkit:**
   ```bash
   sudo nvidia-ctk runtime configure --runtime=docker
   sudo systemctl restart docker
   ```

6. **Run installer:**
   ```bash
   ./worker-install.sh
   ```

## Building Images with Rootless Docker

If you're building the image yourself with rootless Docker:

```bash
# Build
docker build -f Dockerfile.wan-worker -t sogni/comfy-worker:local .

# The ownership normalization happens automatically during build
# No special flags needed
```

The Dockerfile's `chown -R root:root` commands will use your rootless user's mapped root (typically UID 0 in the container, mapped to your user outside), which is exactly what we want.

## Verification

After setup, verify everything works:

```bash
# Check Docker is running
docker info

# Should show "rootless" if using rootless mode
docker info | grep -i rootless

# Test GPU access
docker run --rm --gpus all nvidia/cuda:12.0.0-base-ubuntu22.04 nvidia-smi

# Test worker image
docker run --rm --gpus all --entrypoint python sogni/comfy-worker:latest -c "import torch; print(torch.cuda.is_available())"
```

## Support

If you continue to have issues:

- **Discord:** https://discord.com/invite/2JjzA2zrrc
- **Email:** app@sogni.ai
- **Documentation:** https://docs.sogni.ai

When reporting issues, include:
- Output of `docker info`
- Output of `grep $USER /etc/subuid /etc/subgid`
- Full error message from Docker

---

*Last updated: December 2024*

