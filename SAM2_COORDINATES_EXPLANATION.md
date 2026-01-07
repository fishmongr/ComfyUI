# SAM2 Coordinates Explanation and Integration

## What are SAM2 Coordinates?

**SAM2** (Segment Anything Model 2) is a computer vision model used in **animate-replace** workflows to identify which character/person in a source video should be replaced.

### How They Work

1. **Purpose**: When replacing a character in a video, SAM2 needs to know WHERE in the video frame the character is located
2. **Format**: A JSON string containing an array of coordinate objects: `[{"x": 416, "y": 608}]`
3. **Coordinates**: Each coordinate object has `x` and `y` properties representing pixel positions in the video frame
4. **Usage**: The coordinates act as "click points" - SAM2 segments the object at that location in the video

### Example

For a video with dimensions 640×640:
- Center of frame: `[{"x": 320, "y": 320}]` (width/2, height/2)
- Top-left corner: `[{"x": 0, "y": 0}]`
- Bottom-right: `[{"x": 640, "y": 640}]`

### Typical Usage

- **Default**: Center of frame `[{"x": width/2, "y": height/2}]`
- **Custom**: Artist can specify exact pixel coordinates where the character appears
- **Multiple points**: Can include multiple coordinates for more complex segmentation

---

## Data Flow: projectRequest → Worker Socket

### 1. **Artist Request (projectRequest)**

The artist sends a project request with `sam2Coordinates` in `keyFrames[0]`:

```javascript
{
  keyFrames: [{
    positivePrompt: "...",
    width: 640,
    height: 640,
    sam2Coordinates: '[{"x": 320, "y": 320}]',  // JSON string
    // ... other params
  }]
}
```

### 2. **Sogni Socket Validation** (`controllers/jobsController.js`)

**Location**: Lines 2440-2487 (inside `isModelType('animate-replace')` block)

**Validation Steps**:
1. Checks if `sam2Coordinates` is provided
2. Validates it's a string
3. Parses JSON and validates structure:
   - Must be an array
   - Array must contain at least one object
   - Each object must have numeric `x` and `y` properties
   - Coordinates must be >= 0
4. **NEW: Normalized coordinate detection and conversion**:
   - If all coordinates have values ≤ 1, treats them as normalized (0-1 range)
   - Converts to absolute pixels: `x_pixels = x_normalized * width`, `y_pixels = y_normalized * height`
5. **NEW: Auto-generate default if not provided**:
   - If `sam2Coordinates` not provided, auto-generates center: `[{"x": width/2, "y": height/2}]`
6. Stores validated/converted JSON string to `kf.sam2Coordinates`

**Code**:
```javascript
// Parse and validate sam2Coordinates for animate-replace models
if (isModelType('animate-replace')) {
  const rawSam2Coordinates = kf.sam2Coordinates;
  if (rawSam2Coordinates !== undefined && rawSam2Coordinates !== null) {
    // Validate it's a string
    if (typeof rawSam2Coordinates !== 'string') {
      throw new Error(`sam2Coordinates must be a JSON string`);
    }
    
    // Parse and validate JSON structure
    let parsedCoordinates = JSON.parse(rawSam2Coordinates);
    if (!Array.isArray(parsedCoordinates)) {
      throw new Error(`sam2Coordinates must be a JSON array`);
    }
    
    // Validate each coordinate object
    for (let i = 0; i < parsedCoordinates.length; i++) {
      const coord = parsedCoordinates[i];
      if (typeof coord.x !== 'number' || typeof coord.y !== 'number') {
        throw new Error(`sam2Coordinates[${i}] must have numeric x and y properties`);
      }
      if (coord.x < 0 || coord.y < 0) {
        throw new Error(`sam2Coordinates[${i}] x and y must be >= 0`);
      }
    }
    
    kf.sam2Coordinates = rawSam2Coordinates; // Store validated string
  }
}
```

### 3. **Worker Payload Building** (`helpers/comfyWorkerPayload.js`)

**Location**: Lines 189-192

**Process**:
- Reads `sam2Coordinates` from `keyFrame`
- Adds it to `clientParams` object
- Passes through to worker payload

**Code**:
```javascript
// Pass through animate-replace-specific parameters (validated in jobsController.js)
if (keyFrame.sam2Coordinates !== undefined) {
  clientParams.sam2Coordinates = keyFrame.sam2Coordinates;
}
```

**Result**: `clientParams` now contains:
```javascript
{
  width: 640,
  height: 640,
  // ... other params
  sam2Coordinates: '[{"x": 416, "y": 608}]',  // JSON string
}
```

### 4. **Worker Socket Payload**

The worker payload sent to Node Supervisor contains:

```javascript
{
  jobID: "...",
  workflowId: "wan_v2.2-14b-fp8_animate-replace_lightx2v",
  clientParams: {
    // ... other params
    sam2Coordinates: '[{"x": 416, "y": 608}]',  // JSON string
  },
  assets: [...]
}
```

### 5. **Node Supervisor Processing** (`worker/src/workflows/builder.ts`)

**Location**: Lines 208-224

**Process**:
- Worker builder iterates through manifest parameters
- Finds `sam2Coordinates` in manifest: `{ "node": "95", "path": "inputs.coordinates_positive" }`
- Reads value from `job.clientParams.sam2Coordinates`
- Applies it to workflow node 95, path `inputs.coordinates_positive`

**Code**:
```typescript
// Apply any additional parameters from manifest that are in clientParams
for (const [key, ref] of Object.entries(template.descriptor.parameters ?? {})) {
  if (handledParams.has(key)) continue;
  const value = job.clientParams[key as keyof typeof job.clientParams];
  if (value !== undefined) {
    setParam(graph, template.descriptor, key, value);
  }
}
```

### 6. **ComfyUI Workflow Execution**

**Location**: `workflows/wan2.2/animate_replace_default.json` (node 95)

**Process**:
- Node 95 is a `Sam2Segmentation` node
- Receives `coordinates_positive` input with the JSON string
- SAM2 model uses these coordinates to segment the character in the source video
- The segmented character is then replaced with the character from `referenceImage`

**Workflow Node**:
```json
{
  "95": {
    "inputs": {
      "coordinates_positive": "[{\"x\": 416, \"y\": 608}]",  // From sam2Coordinates
      "sam2_model": [...],
      "image": [...]
    },
    "class_type": "Sam2Segmentation"
  }
}
```

---

## Validation Rules

### Format Requirements
- **Type**: Must be a JSON string (not a JavaScript object)
- **Structure**: Must be a JSON array
- **Array Contents**: Must contain at least one object
- **Object Properties**: Each object must have:
  - `x`: number, >= 0
  - `y`: number, >= 0

### Examples

**Valid**:
```javascript
'[{"x": 416, "y": 608}]'                    // Single coordinate
'[{"x": 0, "y": 0}]'                       // Top-left
'[{"x": 416, "y": 608}, {"x": 500, "y": 700}]'  // Multiple coordinates
```

**Invalid**:
```javascript
'{"x": 416, "y": 608}'                     // Not an array
'[{"x": "416", "y": 608}]'                 // x is string, not number
'[{"x": -10, "y": 608}]'                   // Negative x
'[]'                                        // Empty array
```

---

## Default Behavior

### Automatic Coordinate Handling (Sogni Socket)

**As of the latest update**, Sogni Socket automatically handles SAM2 coordinates:

1. **Normalized Coordinates (0-1 range)**: If all coordinates have values ≤ 1, they are treated as normalized and automatically converted to absolute pixels
   - Example: `[{"x": 0.5, "y": 0.5}]` with 640×480 frame → `[{"x": 320, "y": 240}]`
   - This allows clients to send resolution-agnostic coordinates

2. **Absolute Coordinates**: If any coordinate has values > 1, all coordinates are treated as absolute pixel values and passed through unchanged
   - Example: `[{"x": 320, "y": 240}]` → `[{"x": 320, "y": 240}]` (unchanged)

3. **Auto-Generated Default**: If no `sam2Coordinates` are provided, Sogni Socket automatically generates center coordinates
   - Calculated as: `[{"x": Math.floor(width/2), "y": Math.floor(height/2)}]`
   - This ensures SAM2 always targets the center of the frame by default

### Client Implementation

Clients can now send coordinates in either format:

```javascript
// Normalized (recommended for resolution-agnostic targeting)
sam2Coordinates: '[{"x": 0.5, "y": 0.5}]'  // Always targets center

// Absolute pixels (for precise control)
sam2Coordinates: '[{"x": 320, "y": 240}]'  // Exact pixel location

// Omit entirely (uses auto-generated center)
sam2Coordinates: undefined  // Auto-generates center coordinates
```

---

## Integration Summary

| Step | Location | Action |
|------|----------|--------|
| **1. Artist Request** | Client SDK | Sends `sam2Coordinates` as JSON string in `keyFrames[0]` (normalized or absolute) |
| **2. Sogni Socket Validation** | `jobsController.js:2440-2487` | Validates JSON format, structure, coordinate values. **Converts normalized (0-1) to absolute pixels. Auto-generates center if not provided.** |
| **3. Worker Payload** | `comfyWorkerPayload.js:189-192` | Adds to `clientParams` (now always in absolute pixel coordinates) |
| **4. Worker Socket** | WebSocket | Sends payload to Node Supervisor |
| **5. Node Supervisor** | `builder.ts:208-224` | Reads from `clientParams` and applies to workflow |
| **6. ComfyUI Workflow** | Node 95 | SAM2 uses coordinates to segment character |

---

## Code References

### Sogni Socket
- **Validation & Conversion**: `controllers/jobsController.js:2440-2487`
- **Payload Building**: `helpers/comfyWorkerPayload.js:189-192`

### Node Supervisor
- **Parameter Application**: `worker/src/workflows/builder.ts:208-224`
- **Test Workflows**: `worker/src/test-workflows.ts:184-186` (shows default calculation)

### Workflow Manifests
- **Parameter Definition**: `workflows/wan2.2/manifest.json:588, 638`
- **Node Mapping**: `{ "node": "95", "path": "inputs.coordinates_positive" }`

---

## Notes

1. **JSON String vs Object**: The parameter must be a JSON **string**, not a JavaScript object. This is because it's passed through multiple layers and needs to be serializable.

2. **Coordinate System**: Coordinates are in pixels, with (0,0) at top-left corner of the frame.

3. **Multiple Coordinates**: While the format supports multiple coordinates, typically only one is needed to identify the character location.

4. **Frame Reference**: Coordinates should reference the source video frame dimensions, not the output video dimensions (though they're often the same).

5. **Character Detection**: SAM2 uses these coordinates to identify and segment the character that will be replaced. The segmentation mask is then used throughout the video generation process.

6. **Normalized vs Absolute**: Sogni Socket intelligently detects whether coordinates are normalized (0-1 range) or absolute (pixel values). Clients can use either format:
   - **Normalized** (recommended): `[{"x": 0.5, "y": 0.5}]` - works for any resolution
   - **Absolute**: `[{"x": 320, "y": 240}]` - precise pixel targeting
   - If all coordinates are ≤ 1, they're treated as normalized and converted to pixels

7. **Auto-Generated Defaults**: If no coordinates are provided, Sogni Socket automatically generates center coordinates based on the frame dimensions. This eliminates the need for clients to calculate or provide coordinates in most cases.

