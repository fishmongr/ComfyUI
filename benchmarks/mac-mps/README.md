# Apple Silicon (MPS) benchmarks

Every measurement for the macOS Relaxed worker lives here as one JSON line per
run in `results.jsonl`, produced by `bench.py` against a running ComfyUI
server. Nothing in the runbook or the internal brief should quote a number that
is not in this log.

## Cold vs hot

A **cold** run is the first execution of a configuration on a fresh server:
weights are read from disk (included in `wall_s` as the loader node's
`node_seconds`), and the first sampler step carries Metal shader compilation
and page-cache effects — it is reported separately as `step_first_s`. A **hot**
run is the same prompt submitted again immediately: weights resident, kernels
compiled. `step_mean_steady_s` (mean of steps 2..N) is the number to compare
across configurations; `wall_s` of the hot run is what an artist waits for
once a worker has the model loaded, and `wall_s` of the cold run is what they
wait for after a model switch.

The machine state at submit time (`ram_free_gb`, `swap_used_gb`,
`disk_free_gb`, torch and ComfyUI versions, server argv) is recorded with each
run because unified-memory Macs swap on the boot volume and a laptop with other
apps open is a different machine from a dedicated one.

## Running

```bash
# ComfyUI must be up with the flags under test, e.g.
venv-mac/bin/python main.py --listen 127.0.0.1 --port 8188 --use-pytorch-cross-attention
venv-mac/bin/python benchmarks/mac-mps/bench.py WORKFLOW.json --label krea2-fp16-1024 --repeat 2
venv-mac/bin/python benchmarks/mac-mps/summarize.py            # table from results.jsonl
bash benchmarks/mac-mps/run-matrix.sh                          # the standard matrix below
```

`bench.py` needs `websocket-client` in the ComfyUI venv.

## Standard matrix

| Label | Workflow | What it answers |
| --- | --- | --- |
| `krea2-bf16-1024`, `krea2-fp16-1024`, `krea2-q8-1024`, `krea2-q5km-1024`, `krea2-q8fp16-1024`, `krea2-q5kmfp16-1024` | Krea 2 Turbo T2I 1024², 8 steps, seed 42 | bf16 (native on M3+, emulated on M1/M2) vs fp16 vs the GGUF quants Mac users actually download; the `*fp16` rows dequantize the GGUF straight to fp16 (`UnetLoaderGGUFAdvanced`) instead of the default bf16 |
| `h3-q8-512x288`, `h3-q6k-512x288` | H3 Turbo T2V 512×288×124 f | Q8_0 vs Q6_K transformer: does dequant cost or memory traffic dominate |
| `h3-q8-960x544` | H3 Turbo 960×544×124 f | the Mac-tier candidate |
| `h3-q8-1344x768` | H3 Turbo 1344×768×124 f | the production size (run once; ~1 h per run on an M1 Max) |

Label convention: `<model>-<weights>-<size>`; add a suffix for server flags
(`…-fp16unet`, `…-nightly`). Keep seeds and prompts fixed per workflow so
outputs stay comparable across runs.
