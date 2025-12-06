#!/usr/bin/env python3
"""Audit official templates against worker workflows"""
import json

def extract_sampler_settings(filepath, label):
    """Extract KSampler and ModelSamplingSD3 settings from a template"""
    print(f"\n=== {label} ===")
    with open(filepath, encoding='utf-8') as f:
        data = json.load(f)

    for node in data.get('nodes', []):
        node_type = node.get('type', '')
        mode = node.get('mode', 0)  # 0=enabled, 4=disabled
        widgets = node.get('widgets_values', [])
        node_id = node.get('id', '?')

        if 'KSampler' in node_type:
            mode_str = 'ENABLED' if mode == 0 else 'disabled'
            # KSamplerAdvanced widgets_values format:
            # [add_noise, seed, mode, steps, cfg, sampler_name, scheduler, start_at_step, end_at_step, return_with_leftover_noise]
            # KSampler widgets_values format:
            # [seed, mode, steps, cfg, sampler_name, scheduler, denoise]
            if 'Advanced' in node_type and len(widgets) >= 10:
                print(f"  {node_type} (id:{node_id}) [{mode_str}]:")
                print(f"    add_noise={widgets[0]}, steps={widgets[3]}, cfg={widgets[4]}, sampler={widgets[5]}, scheduler={widgets[6]}")
                print(f"    start_at_step={widgets[7]}, end_at_step={widgets[8]}, return_with_leftover_noise={widgets[9]}")
            elif len(widgets) >= 7:
                print(f"  {node_type} (id:{node_id}) [{mode_str}]:")
                print(f"    steps={widgets[2]}, cfg={widgets[3]}, sampler={widgets[4]}, scheduler={widgets[5]}")

        elif 'ModelSamplingSD3' in node_type:
            mode_str = 'ENABLED' if mode == 0 else 'disabled'
            shift = widgets[0] if widgets else '?'
            print(f"  ModelSamplingSD3 (id:{node_id}) [{mode_str}]: shift={shift}")

# Official templates
print("=" * 60)
print("OFFICIAL TEMPLATES")
print("=" * 60)

extract_sampler_settings('user/default/workflows/video_wan2_2_14B_flf2v.json', 'FLF2V (I2V) Template')
extract_sampler_settings('user/default/workflows/video_wan2_2_14B_t2v.json', 'T2V Template')
extract_sampler_settings('user/default/workflows/video_wan2_2_14B_s2v.json', 'S2V Template')
extract_sampler_settings('user/default/workflows/video_wan2_2_14B_animate.json', 'Animate Template')

# Our worker workflows
print("\n" + "=" * 60)
print("OUR WORKER WORKFLOWS")
print("=" * 60)

def extract_api_format(filepath, label):
    """Extract settings from API format workflow"""
    print(f"\n=== {label} ===")
    with open(filepath, encoding='utf-8') as f:
        data = json.load(f)

    for node_id, node in data.items():
        if not isinstance(node, dict):
            continue
        node_type = node.get('class_type', '')
        inputs = node.get('inputs', {})

        if 'KSampler' in node_type:
            steps = inputs.get('steps', '?')
            cfg = inputs.get('cfg', '?')
            sampler = inputs.get('sampler_name', '?')
            scheduler = inputs.get('scheduler', '?')
            add_noise = inputs.get('add_noise', '?')
            start_at = inputs.get('start_at_step', '?')
            end_at = inputs.get('end_at_step', '?')
            return_noise = inputs.get('return_with_leftover_noise', '?')
            print(f"  {node_type} (id:{node_id}):")
            print(f"    add_noise={add_noise}, steps={steps}, cfg={cfg}, sampler={sampler}, scheduler={scheduler}")
            print(f"    start_at_step={start_at}, end_at_step={end_at}, return_with_leftover_noise={return_noise}")

        elif 'ModelSamplingSD3' in node_type:
            shift = inputs.get('shift', '?')
            print(f"  ModelSamplingSD3 (id:{node_id}): shift={shift}")

extract_api_format('workflows/wan2.2/i2v_default.json', 'i2v_default.json')
extract_api_format('workflows/wan2.2/i2v_full.json', 'i2v_full.json')
extract_api_format('workflows/wan2.2/animate_move_default.json', 'animate_move_default.json')
extract_api_format('workflows/wan2.2/animate_move_full.json', 'animate_move_full.json')
extract_api_format('workflows/wan2.2/animate_mix_default.json', 'animate_mix_default.json')
extract_api_format('workflows/wan2.2/animate_mix_full.json', 'animate_mix_full.json')

# Add T2V and S2V
extract_api_format('workflows/wan2.2/t2v_default.json', 't2v_default.json')
extract_api_format('workflows/wan2.2/t2v_full.json', 't2v_full.json')
extract_api_format('workflows/wan2.2/s2v_default.json', 's2v_default.json')
extract_api_format('workflows/wan2.2/s2v_full.json', 's2v_full.json')

# Check Animate template subgraphs
print("\n=== Animate Template - Subgraph KSamplers ===")
with open('user/default/workflows/video_wan2_2_14B_animate.json', encoding='utf-8') as f:
    data = json.load(f)

if 'definitions' in data and 'subgraphs' in data['definitions']:
    for sg in data['definitions']['subgraphs']:
        sg_name = sg.get('name', '?')
        for node in sg.get('nodes', []):
            node_type = node.get('type', '')
            widgets = node.get('widgets_values', [])
            node_id = node.get('id', '?')
            if 'KSampler' in node_type:
                if len(widgets) >= 7:
                    print(f"  {sg_name} / {node_type} (id:{node_id}): steps={widgets[2]}, cfg={widgets[3]}, sampler={widgets[4]}, scheduler={widgets[5]}")

