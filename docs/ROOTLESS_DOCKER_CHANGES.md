# Rootless Docker Compatibility Changes

## Summary

This update makes Sogni Fast Worker fully compatible with rootless Docker installations by addressing UID/GID mapping issues and providing automatic detection and resolution.

## Problem

Users with rootless Docker encountered errors when pulling the image:

```
failed to register layer: failed to Lchown "/opt/comfy/worker/node_modules/@tensorflow/tfjs-node/lib/napi-v8/tfjs_binding.node" 
for UID 1258672, GID 89939: lchown ... invalid argument
```

**Root Cause:** npm packages can contain files with arbitrary UIDs/GIDs from upstream build environments. These high UIDs (>1,000,000) exceed the default rootless Docker subordinate ID range (65,536), causing the Docker daemon to fail when trying to map them into the user's namespace.

## Solutions Implemented

### 1. Dockerfile Changes (`Dockerfile.wan-worker`)

**Changes:**
- Added ownership normalization after `npm ci` and `npm prune`
- All `node_modules` files are set to `root:root` ownership
- Standardized permissions (644 for files, 755 for directories)

**Benefits:**
- Eliminates high UIDs/GIDs in the image layers
- Works with both rootless and rootful Docker
- No performance impact

**Code Added:**
```dockerfile
RUN cd worker && npm ci && \
    find /opt/comfy/worker/node_modules -type f -exec chmod 644 {} + && \
    find /opt/comfy/worker/node_modules -type d -exec chmod 755 {} + && \
    chown -R root:root /opt/comfy/worker/node_modules
```

### 2. Installer Script Changes (`installer/worker-install.sh`)

**Changes:**
- Added automatic rootless Docker detection
- Added subordinate ID range checking (`/etc/subuid`, `/etc/subgid`)
- Added interactive range expansion with user consent
- Includes automatic Docker stop/restart around range changes

**New Function:** `check_and_expand_subuid_subgid()`

**Benefits:**
- Zero-friction experience for users with rootless Docker
- Automatic detection and resolution
- Safe with backups and user confirmation
- Clear warnings if user declines expansion

**User Flow:**
1. Installer detects rootless Docker
2. Checks if ranges are sufficient (< 1,300,000)
3. If insufficient, offers to expand with explanation
4. If accepted: stops Docker, backs up files, expands ranges, restarts Docker
5. If declined: warns and asks to continue anyway

### 3. Documentation Updates

**New Documentation:**
- `docs/ROOTLESS_DOCKER.md` - Comprehensive rootless Docker guide
- Updated `README.Docker.md` - Added rootless troubleshooting section
- Updated `installer/README.md` - Added quick rootless fix reference

**Coverage:**
- What is rootless Docker
- Why the UID/GID issue occurs
- Automatic and manual setup instructions
- Troubleshooting guide
- How to switch to rootful Docker if needed

## Testing Recommendations

### Test Cases

1. **Fresh rootless Docker install with small ranges:**
   - Verify detection works
   - Verify expansion offer appears
   - Test accepting expansion
   - Test declining expansion

2. **Rootless Docker with sufficient ranges:**
   - Verify detection works
   - Verify no expansion needed message

3. **Rootful Docker:**
   - Verify no rootless-specific checks run
   - Verify normal flow continues

4. **Image build:**
   - Build image with rootless Docker
   - Verify ownership normalization occurs
   - Verify no high UIDs in `node_modules`

5. **Image pull:**
   - Pull latest image with rootless + expanded ranges
   - Verify no UID/GID errors
   - Verify worker starts normally

### Manual Testing Steps

```bash
# Test 1: Rootless Docker detection
./worker-install.sh
# Should show: "Detected rootless Docker installation"

# Test 2: Range checking
# Temporarily reduce range in /etc/subuid and /etc/subgid
# Run installer, should offer expansion

# Test 3: Image pull
docker pull sogni/comfy-worker:latest
# Should complete without UID/GID errors

# Test 4: Worker startup
./worker-start.sh
# Should start normally

# Test 5: Verify ownership in image
docker run --rm sogni/comfy-worker:latest ls -ln /opt/comfy/worker/node_modules/@tensorflow/tfjs-node/lib/napi-v8/
# All files should show UID 0, GID 0
```

## Rollout Plan

### Phase 1: Image Build
1. Build new image with ownership normalization
2. Test locally with rootless Docker
3. Push to Docker Hub as `sogni/comfy-worker:latest`

### Phase 2: Installer Update
1. Deploy updated `worker-install.sh` to installer packages
2. Update installer VERSION to 0.1.55 or higher
3. Update download links

### Phase 3: Documentation
1. Publish `docs/ROOTLESS_DOCKER.md` to documentation site
2. Update online docs at docs.sogni.ai
3. Announce in Discord

### Phase 4: User Communication
1. Discord announcement about rootless Docker support
2. Note in release notes / changelog
3. Update FAQ with rootless Docker questions

## Backward Compatibility

✅ **All changes are backward compatible:**
- Rootful Docker users see no changes
- Existing workflows continue to work
- No breaking changes to image or installer

## User Impact

**Before:**
- Rootless Docker users: Image pull failed with cryptic errors
- Required manual `/etc/subuid` editing or switching to rootful

**After:**
- Rootless Docker users: Automatic detection and guided setup
- One-click range expansion with clear explanations
- Reduced support burden

## Support Considerations

**Expected Support Questions:**
1. "What is rootless Docker?" → Point to `docs/ROOTLESS_DOCKER.md`
2. "Should I use rootless or rootful?" → Recommend rootful for simplicity
3. "Range expansion failed" → Check sudo permissions, Docker restart
4. "Still getting errors" → Verify ranges with `grep $USER /etc/subuid`

**Discord Response Template:**
```
Thanks for reporting! This is a rootless Docker UID/GID mapping issue.

Quick fix:
1. Run `./worker-install.sh` 
2. When prompted, choose to expand subordinate ID ranges
3. The installer handles everything automatically

Manual fix: See https://docs.sogni.ai/rootless-docker

Or switch to rootful Docker (recommended for ease of use)
```

## Files Modified

1. `Dockerfile.wan-worker` - Ownership normalization
2. `installer/worker-install.sh` - Detection and auto-expansion
3. `README.Docker.md` - Troubleshooting section
4. `installer/README.md` - Quick reference
5. `docs/ROOTLESS_DOCKER.md` - New comprehensive guide

## Next Steps

- [ ] Review changes
- [ ] Test with rootless Docker environment
- [ ] Build and push new image to Docker Hub
- [ ] Update installer packages
- [ ] Update online documentation
- [ ] Announce in Discord

## Questions?

Contact:
- Discord: https://discord.com/invite/2JjzA2zrrc
- Email: app@sogni.ai

---

*Created: December 2024*

