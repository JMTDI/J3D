#!/usr/bin/env python3
"""Builds server/orca-schema.json (labels, tooltips, ranges, enums and the Print/Filament/Printer tab layout)
from an OrcaSlicer source checkout.  Usage: gen-orca-schema.py /path/to/OrcaSlicer"""
import json, re, sys, os

root = sys.argv[1]
pc = open(os.path.join(root, 'src/libslic3r/PrintConfig.cpp'), encoding='utf8').read()
tab = open(os.path.join(root, 'src/slic3r/GUI/Tab.cpp'), encoding='utf8').read()
preset = open(os.path.join(root, 'src/libslic3r/Preset.cpp'), encoding='utf8').read()
publish = open(os.path.join(root, 'src/libslic3r/PublishSettings.cpp'), encoding='utf8').read()

STR = r'"(?:[^"\\]|\\.)*"'
def lit(s):
    return ''.join(m.group(0)[1:-1].replace('\\"', '"').replace('\\n', '\n').replace('\\\\', '\\') for m in re.finditer(STR, s))
def L(body, field):
    m = re.search(r'\b' + field + r'\s*=\s*(?:_?L|L_CONTEXT)\(\s*((?:' + STR + r'\s*)+)(?:,\s*' + STR + r')?\)', body)
    return lit(m.group(1)) if m else None

# option definitions
defs = {}
parts = re.split(r'\n\s*def\s*=\s*this->add(?:_nullable)?\(\s*"', pc)
for p in parts[1:]:
    m = re.match(r'([a-zA-Z0-9_]+)"\s*,\s*(co\w+)', p)
    if not m: continue
    key, typ = m.groups()
    body = p[:p.find('\n    def = this->add') if '\n    def = this->add' in p else len(p)]
    d = {'type': typ}
    for f in ('label', 'tooltip', 'sidetext', 'category'):
        v = L(body, f)
        if v is not None: d[f] = v
    for f in ('min', 'max'):
        m2 = re.search(r'\bdef->' + f + r'\s*=\s*(-?[0-9.]+)\s*;', body)
        if m2: d[f] = float(m2.group(1))
    m2 = re.search(r'def->mode\s*=\s*(com\w+)', body)
    if m2: d['mode'] = {'comSimple': 0, 'comAdvanced': 1, 'comDevelop': 2}.get(m2.group(1), 1)
    ev = re.findall(r'enum_values\.(?:push_back|emplace_back)\(\s*"([^"]*)"\s*\)', body)
    el = re.findall(r'enum_labels\.(?:push_back|emplace_back)\(\s*(?:_?L|L_CONTEXT)\(\s*((?:' + STR + r'\s*)+)(?:,\s*' + STR + r')?\)\s*\)', body)
    if ev:
        d['enum'] = [[v, lit(el[i]) if i < len(el) else v] for i, v in enumerate(ev)]
    if re.search(r'def->multiline\s*=\s*true', body): d['multiline'] = True
    if 'GUIType::color' in body: d['color'] = True
    defs[key] = d

# options defined in a loop over the axes ("machine_max_speed_" + axis.name)
for pfx in ('machine_max_speed_', 'machine_max_acceleration_', 'machine_max_jerk_'):
    base = defs.get(pfx + 'x')
    if base: continue
    m = re.search(r'this->add\("' + pfx + r'" \+ axis\.name, (co\w+)\)(.*?)\n\s*\}', pc, re.S)
    if not m: continue
    body = m.group(2)
    for ax in 'xyze':
        d = {'type': m.group(1)}
        for f in ('label', 'tooltip', 'sidetext', 'category'):
            v = L(body, f)
            if v is not None: d[f] = v.replace('%1%', ax.upper()) if '%1%' in v else v
        if 'label' in d and ax.upper() not in d['label'] and pfx != 'machine_max_acceleration_': d['label'] += ' ' + ax.upper()
        d['mode'] = 1
        defs[pfx + ax] = d

# per-filament overrides of printer options (filament_retraction_length ...) are cloned from the printer option
for k in list(defs):
    if 'filament_' + k not in defs and '"filament_' + k + '"' in tab:
        defs['filament_' + k] = dict(defs[k])

def func(name):
    i = tab.index(name)
    m = re.search(r'\n(?:void|bool|int|wxString|std::\w+|Slic3r::GUI::\w+)[\w:<>\*& ]* Tab\w*::\w+\(', tab[i + 20:])
    return tab[i: i + 20 + (m.start() if m else len(tab))]

def layout(src, flat_page=None):
    pages = []
    for raw in src.split('\n'):
        line = raw.strip()
        if line.startswith('//'): continue
        m = re.search(r'add_options_page\(\s*(?:_?L)\(\s*"([^"]+)"', line)
        if m:
            pages.append({'page': m.group(1), 'groups': []}); continue
        m = re.search(r'new_optgroup\(\s*(?:_?L)\(\s*"([^"]+)"', line)
        if m and pages:
            pages[-1]['groups'].append({'name': m.group(1), 'keys': []}); continue
        if not pages: continue
        if not pages[-1]['groups']: pages[-1]['groups'].append({'name': '', 'keys': []})
        if re.search(r'append_single_option_line|get_option|append_option|create_line_with_widget|append_line|append_option_line', line) or re.match(r'^(for\s*\(.*\{\s*)?"[a-z][a-z0-9_]*"\s*[,}]', line):
            for k in re.findall(r'"([a-z][a-zA-Z0-9_]*)"', line):
                if k in defs and k not in pages[-1]['groups'][-1]['keys']:
                    pages[-1]['groups'][-1]['keys'].append(k)
    for p in pages:
        p['groups'] = [g for g in p['groups'] if g['keys']]
    return [p for p in pages if p['groups']]

tabs = {
    'process': layout(func('void TabPrint::build()')),
    'filament': layout(func('void TabFilament::build()') + func('void TabFilament::add_filament_overrides_page()')),
    'machine': layout(func('void TabPrinter::build_fff()') + func('PageShp TabPrinter::build_kinematics_page()') + func('void TabPrinter::build_unregular_pages(')),
}
def publish_list(fn):
    m = re.search(fn + r'\(\)\s*\{.*?options = \{(.*?)\};', publish, re.S)
    return re.findall(r'\{\s*"([a-z_0-9]+)"', m.group(1)) if m else []

# The printer's Extruder page is built from helper lists, which the line scanner can't see
ext = [('Basic information', ['nozzle_diameter', 'nozzle_volume_type']),
       ('Layer height limits', ['min_layer_height', 'max_layer_height']),
       ('Position', ['extruder_offset']),
       ('Retraction', publish_list('publishable_printer_retraction_options')),
       ('Z-Hop', publish_list('publishable_printer_z_hop_options')),
       ('Retraction when switching material', ['retract_length_toolchange', 'retract_restart_extra_toolchange', 'long_retractions_when_cut', 'retraction_distances_when_cut'])]
have = {k for p in tabs['machine'] for g in p['groups'] for k in g['keys']}
ep = {'page': 'Extruder', 'groups': [{'name': n, 'keys': [k for k in ks if k in defs and k not in have]} for n, ks in ext]}
ep['groups'] = [g for g in ep['groups'] if g['keys']]
old = next((p for p in tabs['machine'] if p['page'] == 'Extruder'), None)
if old and ep['groups']:
    names = {g['name'] for g in old['groups']}
    for g in ep['groups']:
        same = next((x for x in old['groups'] if x['name'] == g['name']), None)
        if same: same['keys'] += [k for k in g['keys'] if k not in same['keys']]
        else: old['groups'].append(g)
elif ep['groups']: tabs['machine'].insert(1, ep)

# Every other option Orca keeps in a preset goes on an "Other settings" page, so nothing the engine accepts is hidden.
def preset_list(name):
    m = re.search(r'static std::vector<std::string> ' + name + r'\s*\{(.*?)\}\s*;', preset, re.S)
    return re.findall(r'"([a-z_0-9A-Z]+)"', re.sub(r'/\*.*?\*/|//[^\n]*', '', m.group(1), flags=re.S)) if m else []
HIDE = re.compile(r'^(compatible_|inherits|name$|from$|version$|setting_id|filament_id|print_settings_id|filament_settings_id|printer_settings_id|.*_plugin_config_overrides|.*_extruder_variant|print_extruder_|printer_extruder_|extruder_variant_list|upward_compatible|default_(print|filament)_profile|default_materials|printer_model|printer_variant|printer_technology|bed_custom_|print_host|printhost_|flashforge_serial|host_type|thumbnails$|filament_colour$|extruder_colour$)')
lists = {'process': preset_list('s_Preset_print_options'), 'filament': preset_list('s_Preset_filament_options'),
         'machine': preset_list('s_Preset_printer_options') + preset_list('s_Preset_machine_limits_options')}
for kind, keys in lists.items():
    placed = {k for p in tabs[kind] for g in p['groups'] for k in g['keys']}
    other = []
    for k in dict.fromkeys(keys):
        if k in placed or HIDE.match(k) or k not in defs or 'label' not in defs[k]: continue
        other.append(k)
    if other: tabs[kind].append({'page': 'Other settings', 'groups': [{'name': 'Not shown on Orca\'s own tabs', 'keys': other}]})

used = {k for t in tabs.values() for p in t for g in p['groups'] for k in g['keys']}
out = {'tabs': tabs, 'opts': {k: v for k, v in defs.items() if k in used}}
json.dump(out, open(os.path.join(os.path.dirname(__file__), '..', 'server', 'orca-schema.json'), 'w'), separators=(',', ':'), ensure_ascii=False)
for n, t in tabs.items(): print(n, [p['page'] for p in t], sum(len(g['keys']) for p in t for g in p['groups']))
print(len(out['opts']), 'options')
