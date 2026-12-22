import { aiChat } from './aiproxy.js';

// FDM design rules shared by every CAD prompt.
export const PLAYBOOK = `
FDM design rules (apply them without being asked):
- Walls at least 1.2 mm (3 perimeters of a 0.4 mm nozzle is 1.2); features thinner than 0.8 mm do not print. Text and ribs at least 0.8 mm wide and 0.6 mm tall.
- Holes print about 0.2 mm small: screw clearance holes M2 2.4, M3 3.4, M4 4.5, M5 5.5, M6 6.6; press-fit pins and magnets +0.1 to 0.15 mm; heat-set inserts follow their datasheet (M3 about 4.0 mm). Sliding or hinged fits need 0.3 mm clearance per side; snap fits 0.2.
- Keep overhangs under 45 degrees: use chamfers instead of flat ceilings, teardrop or diamond-shaped horizontal holes, bridges under 40 mm.
- Give the part a large flat face on the bed (z=0). Fillet inside corners that carry load (r at least 1 mm); layer lines are the weak direction, so keep tension loads along the layers, not across them.
- Split anything over 200 mm or awkward to print into parts with alignment pins or tongue-and-groove joints.`;

export async function chat(ai, messages, asJson = true) {
  const text = await aiChat(ai, messages);
  if (!asJson) return text;
  const json = text.match(/\{[\s\S]*\}/);
  if (!json) throw new Error('AI returned no JSON');
  return json[0];
}
