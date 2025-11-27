#!/usr/bin/env python3
"""
Extract active nodes AND subgraph definitions from official Wan 2.2 S2V workflow.
This creates a proper API-compatible template that includes the extend subgraphs.
"""

import json

# Load the official workflow
with open('user/default/workflows/video_wan2_2_14B_s2v.json', 'r', encoding='utf-8') as f:
    workflow = json.load(f)

# Extract only active nodes (mode != 4)
active_nodes = {}
for node in workflow['nodes']:
    if node.get('mode', 0) != 4:  # mode=4 means bypassed
        node_id = str(node['id'])
        # Convert to API format
        active_nodes[node_id] = {
            'inputs': {},
            'class_type': node['type'],
            '_meta': {
                'title': node.get('title', node['type'])
            }
        }
        
        # Process inputs
        for input_def in node.get('inputs', []):
            input_name = input_def['name']
            link = input_def.get('link')
            
            if link is not None:
                # Find the link details
                link_data = None
                for l in workflow['links']:
                    if l[0] == link:
                        link_data = l
                        break
                
                if link_data:
                    # link format: [link_id, source_node, source_slot, target_node, target_slot, type]
                    source_node = str(link_data[1])
                    source_slot = link_data[2]
                    active_nodes[node_id]['inputs'][input_name] = [source_node, source_slot]
            else:
                # Use widget value if available
                if 'widget' in input_def and node.get('widgets_values'):
                    # Find the widget index
                    widget_name = input_def['widget']['name']
                    # Use widgets_values directly
                    if node.get('widgets_values'):
                        for i, val in enumerate(node['widgets_values']):
                            active_nodes[node_id]['inputs'][input_name] = val
                            break

# Create API format with subgraph definitions
api_prompt = {
    'nodes': active_nodes,
    'definitions': workflow.get('definitions', {})
}

# Save in the new API format that includes definitions
output_file = 'scripts/last_prompt_api_format_s2v_official_v2.json'
with open(output_file, 'w', encoding='utf-8') as f:
    json.dump(api_prompt, f, indent=2)

print(f"[OK] Extracted {len(active_nodes)} active nodes")
print(f"[OK] Included {len(workflow.get('definitions', {}).get('subgraphs', []))} subgraph definitions")
print(f"[OK] Saved to: {output_file}")
print("\nSubgraphs included:")
for subgraph in workflow.get('definitions', {}).get('subgraphs', []):
    print(f"  - {subgraph['id']}: {subgraph.get('name', 'unnamed')}")

