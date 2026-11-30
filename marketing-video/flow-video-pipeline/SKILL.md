---
name: flow-video-pipeline
description: End-to-end pipeline for making smooth, consistent character videos in Google Flow (Veo) where every clip is 8 seconds or less. Builds, in order, the character (face Ingredient + anchors + text voice block), the location (master still + 6 camera-angle stills), the shot list (each shot names its angle still and moves the camera only one step from the previous shot), and the final per-shot video prompts with dialogue inside the prompt. Every object in the room (devices, wall art, furniture, plants) is locked in a set inventory so it keeps the same color, design and position in every shot. Use this WHENEVER the user wants to create a video, reel, scene or series in Google Flow / Veo, mentions clip length limits, smooth camera path, consistent character or location, shots from different angles, location stills, voice for a character, or asks for a character + location + shots workflow, even if they don't say "pipeline".
---

# FLOW-VIDEO-PIPELINE

One workflow from an idea to ready-to-paste Flow prompts. Goal: a sequence of clips under 8 seconds each that cut together as one smooth scene: same face, same voice, same room, camera moving along a believable path.

## Ground rules

- **Commentary in the user's language. All generation prompts in English, in code blocks.** Spoken dialogue stays in the spoken language (ask once per project; default to what the user writes dialogue in).
- **Hard cap: 8 seconds per clip.** Spoken audio must fit in about 6 to 7 seconds (roughly 16 to 20 Hebrew or 18 to 22 English words), leaving a 1 second tail. Never more than one cut inside a generation.
- **Work in stages and stop at each gate.** Never run the next stage until the user confirms the current one. Skip stages whose assets already exist in the conversation (reuse them verbatim).
- **Set continuity is a hard rule.** The room is a locked inventory (Stage 2a). No object changes color, material, design or position between stills or shots, wall art never moves, and nothing appears, disappears or duplicates except in a scripted prop beat.
- **Voice separation is a hard rule.** Every speaking character has their own named, locked voice block (Stage 1c), and the cast is built to sound clearly different (Stage 1d). No two characters share a voice, and no character's voice drifts toward another's.
- **Deliver edits as full rewritten prompts, never diffs.**
- Name production risks honestly (what Flow may fail to hold and why). Don't generate tests unless asked.
- At most one clarifying question at a time. At a fork, pick a sensible default and say in one line how to change it.

## Stage overview

1. **Characters:** for each character, a face Ingredient, anchors and a voice block; for two or more speakers, a voice cast sheet
2. **Location:** master still, then 6 angle stills
3. **Shot list:** scripted, ≤8s per shot, each shot bound to an angle still
4. **Shot prompts:** one complete English prompt per shot
5. **Continuity check:** verify the camera path and consistency before the user generates

## Stage 1: Character

If the character already exists in the chat (sheet, anchors, voice), reuse it verbatim and skip to Stage 2.

Run 1a to 1c once per character. Anyone who speaks on or off camera (an interviewer, a voice from another room) is a character and gets a voice block, even if they never get a face Ingredient.

### 1a. Face Ingredient (the anchor)
A separate still-image prompt: tight head-and-shoulders portrait, face filling the frame, maximum identity detail. Generated once, saved as a reusable Flow **Ingredient**, never regenerated.
Build it from: `Cinematic close-up portrait photograph of a real man/woman, head and shoulders framing, face filling the frame at maximum identity detail.` + photo block + anti-plastic block + no-celebrity line + a Character block (ethnicity, age, skin, face, hair, anchors, grooming or makeup line, build) + plain neutral clothing + light note "every pore clearly readable". No costume, poses or panels.

- Photo block (editorial): `Editorial fashion photography, shot on Hasselblad, 85mm f1.4, shallow depth of field, hyperrealistic, ultra detailed skin texture, 8k`.
- Anti-plastic block, always: `photorealistic with completely matte unretouched natural skin showing authentic visible pores, fine peach fuzz, natural skin imperfections, real human texture, no plastic skin, no doll-like overdone features, no airbrushing, no skin smoothing, no porcelain finish, no CGI rendering`. Never write "porcelain skin" as a positive.
- **Anchors: 2 to 3 per character** (moles, scars, freckles, an accessory), written as `(signature anchor: X; second anchor: Y; third anchor: Z)` and copied VERBATIM into every later prompt.
- Men: grooming line, plus the LEAN block (`LEAN ANGULAR face, NOT round, NOT chubby, NO double chin, sharp defined jawline`; body `LEAN ATHLETIC build, NOT heavyset`).
- Women: mandatory makeup line (`COMPLETELY BARE NO-MAKEUP FACE` or a specific makeup written as an anchor).
- Ethnicity: write `EUROPEAN woman/man with FAIR LIGHT PALE skin`-style explicit wording; "Caucasian" gets ignored. Age: be explicit and use "NOT younger / NOT older" qualifiers.
- Keep prompts ≤ ~3500 characters. Put age, ethnicity, gender and anything critical in the FIRST paragraph, because Flow silently cuts the tail.
- Negations are weak. Write positively ("eyes fully visible, no eyewear of any kind") and avoid naming the unwanted thing.

### 1b. Look (optional full-body sheet)
If the user wants outfit coverage: a 3-panel sheet (full body, side bust, frontal bust), same outfit in all panels, face Ingredient attached with `matching the attached reference Ingredient in every detail`. Include the modest block: `Modest fully-clothed editorial styling, no sexualized framing, no revealing styling, opaque thick fabric only, no see-through fabric, conservative natural styling, fully covering torso.` Include the no-IP block: `No real brand logos, no commercial branding, no copyrighted graphics or text, no celebrity likeness, no movie character references. All graphics and patterns are original generic abstract designs.`

### 1c. Voice block
In Flow the voice is generated with the video, so the voice is TEXT that travels in every prompt, word for word, like an anchor. Write one block per character, label it with the character's name, and lock it:

```
VOICE: [NAME] (identical in every shot): [age + gender], [pitch register: low / mid-low / mid / mid-high / high], [accent with anti-drift qualifiers, e.g. "native Israeli Hebrew, not posh, not theatrical"], [timbre, e.g. warm and slightly husky / bright and clear / dry and gravelly], [pacing in words, e.g. slow and deliberate / brisk and clipped], [one or two signature quirks], [energy level]. Speaks ONLY [language] throughout, never any other language. Same voice, same pitch and same recording quality in every shot. This voice belongs ONLY to [NAME].
```
Add a one-line **seed phrase** from the character's real scripts to anchor delivery. Each character's seed phrase is different and shows their quirk.

Every field must be filled with concrete words. "Normal voice" or "pleasant" is not a voice.

### 1d. Voice cast sheet (two or more speakers)
Flow will blend two similar voice descriptions into one voice, or give a line to the wrong mouth. When more than one character speaks in the project, define the voices against each other before any shot is written:

```
VOICE CAST
| Character | Age + gender | Pitch | Timbre | Pace | Accent | Energy | Signature quirk |
|---|---|---|---|---|---|---|---|
| [NAME A] | ... | ... | ... | ... | ... | ... | ... |
| [NAME B] | ... | ... | ... | ... | ... | ... | ... |
```

Rules for the cast:
- **Contrast on at least three axes** between any two characters, and one of them must be pitch or timbre. Age and gender alone are not enough: two women in their thirties need, for example, mid-high bright and brisk against low husky and slow.
- **No shared quirk.** Each signature quirk (a laugh before answering, a drawn-out "so", trailing off mid-sentence) belongs to one character only.
- **Same-gender pairs get extra separation:** push pitch at least two steps apart on the register scale and give them different pacing.
- **Different accents only if the story supports it.** If everyone speaks the same native accent, separate them by pitch, timbre and pace instead, and keep identical accent wording so Flow doesn't invent a foreign accent.
- Write a one-line **contrast note** under the table, e.g. `[A] is the higher, faster, brighter voice; [B] is the lower, slower, warmer voice.` This line travels into every multi-speaker shot.
- The cast sheet is locked like the set inventory: never reword a voice block to make a shot work. If two voices still blend in Flow, widen the contrast in the sheet and rewrite every prompt from it.

**Gate:** user approves each character's Ingredient prompt, anchors and voice block, and the voice cast sheet if there is more than one speaker.

## Stage 2: Location

Create a location kit so every shot reuses the same space. Ask for or infer: what the place is, time of day, key light source and direction, 3 to 5 permanent landmarks (window, shelf, desk, plant, door).

### 2a. Master still
An EMPTY wide establishing still: no people, lived-in not staged, no brands, no readable text, no real signage. State the key light (source, direction, color) and the time of day explicitly, and describe the landmarks and where they sit (left, right, behind). This still defines the room's geometry for everything else.

**SET INVENTORY (write it together with the master still, lock it, reuse it verbatim everywhere).** After the master still prompt, write a numbered inventory of every permanent object that can ever appear on camera. One line per object:
`N. [object], [generic design], [ONE named color + finish/material], [size], [position: which wall or surface + left/center/right of it + relative to a named landmark]`

Rules:
- **Devices** (laptop, phone, monitor, speaker, headphones, lamp, camera): generic design, one named color and finish, screen state (off/closed/blurred generic), no logo, no readable text. Write `matte silver aluminium laptop, generic design, no logo`, never a real brand name. The no-IP rule applies and Flow filters brands; consistency comes from locking the spec (type, color, finish, size, position), not the brand.
- **Wall art, photos, shelves:** exact count, frame color and finish, size, what the image shows (described once, abstract and generic, e.g. `small unframed abstract print in terracotta and sand`), and exact position (e.g. `centered 40 cm above the desk, 20 cm left of the window`).
- **Furniture, plants, textiles:** type, color, material, count, position.
- **Movable props:** their DEFAULT state (laptop closed, mug at the desk's right edge). A state change is a scripted beat inside a shot, never something a still shows differently.
- **Exact numbers** ("three herb pots", "one cactus", "two books") so objects don't multiply.
- **Cover the whole room.** The inventory must include the wall behind the master camera and both side walls, even though the master doesn't show them, because the other angles will. Otherwise those stills invent new objects.

The inventory is the single source of truth. If a still contradicts it, reroll the still, never edit the inventory to match.

### 2b. The six angle stills
Generate each from the master still (attached as reference) with the line `same room, same layout, same objects and same lighting as the attached master still; only the camera position changes`. Camera positions sit on a ring around the subject area:

| ID | Camera position | Framing | Typical use |
|---|---|---|---|
| A1 | Front, eye level | Wide | Establishing, opening, closing |
| A2 | Left 45° | Medium | Main talking angle |
| A3 | Right 45° | Medium | Reverse of A2 |
| A4 | Left, close | Tight / over-the-shoulder toward a landmark | Emphasis, emotional beat |
| A5 | Right, close | Tight / detail of a surface or prop | Insert, hands, detail |
| A6 | Opposite wall | Wide reverse | Scene change, breather |

**Neighbor map (the smooth path):** A1↔A2, A1↔A3, A2↔A4, A3↔A5, A4↔A6, A5↔A6. A1 to A6 is never a single step.

Every angle still: empty (no people), identical light direction and color, same time of day, same landmarks in correct relative positions.

**Set lock in every angle prompt:** paste the SET INVENTORY verbatim, then add one line listing which inventory items are visible from THIS camera and where they fall in THIS frame (mirror left and right correctly for the camera position). Items outside the frame are neither shown nor invented. Never introduce a new object in an angle still (no extra shelf, print, plant or device); if an angle needs something, add it to the inventory first and regenerate the stills it affects. Devices keep the same color, finish and generic design in every angle; wall art keeps the same count, frame and position relative to its landmark.

Honestly flag that Flow may drift small objects between stills (color shifts, a print that moves, a device that changes design); fix by rerolling the offending still, not by editing prompts.

**Gate:** user approves the six stills (or tells you which to reroll).

## Stage 3: Shot list

Take the script or idea (write it with the rules below if the user only gave a topic).

### Script rules
- Clean spoken text, short sentences, real speech rhythm, in the character's voice. No stage directions inside the spoken lines.
- Hook first: the surprising word in the first line. One CTA line at the end, marked so it can be deleted.
- No health cures, no guaranteed financial returns, no brands.
- Sound human: no rule-of-three, one self-interruption, one uselessly specific detail, uneven rhythm.

### Shot rules
- **Each shot ≤ 8 seconds total, with ≤ ~6.5 seconds of speech.** Split mid-sentence if needed.
- **Each shot is bound to ONE angle still (A1 to A6).**
- **Smooth path:** consecutive shots use the same angle or a neighbor per the neighbor map. Never jump across the ring. If the story needs a far jump, insert a bridge shot (an insert on A5, or a wide on A1).
- **Vary framing:** avoid three shots in a row on the same angle.
- Each shot gets a one-line **motion note** (static with alive micro-movement, slow push-in, slight handheld drift). Camera motion must match the direction of the next shot where possible (push toward the next angle's side).
- **Handoff:** for shots on the same angle that continue an action, mark `CONTINUE FROM LAST FRAME`.
- Props and positions: state the character's position in the room at the end of each shot so the next shot starts there.
- **Speakers:** tag every spoken line with its speaker's name. Prefer one speaker per shot; Flow holds two separate voices far better across a cut than inside one clip. If two characters must talk in the same shot, give it at most two short lines, one per speaker, with a clear pause between them, and keep the speaker's face toward camera on their line.
- **Set state:** also track every movable prop's state (laptop open or closed, mug moved, door open) at the end of each shot and carry it into the next shot's start. A prop changes state only in a scripted beat. If a shot must start in a state the angle still doesn't show (e.g. laptop open while the still shows it closed), declare it in that shot's TOP PRIORITY.

Output a clean card:

```
[Title], [N shots, ~S seconds]
On-screen hook caption: "..."
Shot 1 (A1 wide, ~7s, slow push-in): [NAME A] "spoken line"  | ends: seated at desk, hands on keyboard | set: laptop closed, mug on desk
Shot 2 (A2 medium, ~8s, static alive): [NAME B] "spoken line" | ends: ... | set: ...
```

**Gate:** user approves the shot list.

## Stage 4: Shot prompts

One complete English prompt per shot, in its own code block, with a short header line. Section order:

```
TOP PRIORITY (read first): 4 to 6 numbered rules this shot lives or dies by
=== REFERENCE KEY ===
@image1 = character face Ingredient (identity reference ONLY, NEVER its lighting)
@image2 = angle still [A#] of the location (scene reference only, generic, no brands, no readable text)
@image3 = second character's face Ingredient (only when they are in frame)
@video1 = previous shot (only for CONTINUE FROM LAST FRAME)
CHARACTER (anchors verbatim, per character in frame)
SET LOCK (inventory lines for the objects visible from this angle, verbatim)
VOICE (verbatim voice block of each speaker in this shot, plus the contrast note if two speak) + DIALOGUE (quoted verbatim, tagged by speaker)
CRITICAL RELIGHT
CAMERA (angle, framing, motion; alive, never "tripod")
ACTING TASK
Physics and props
Consistency
Technical (8 seconds max)
Audio
SHOT BREAKDOWN (timed beats)
```

Rules for each section:

- **TOP PRIORITY** must include: face and identity match @image1 for the entire take; the location matches @image2 exactly, with every object keeping its color, design and position; speaks ONLY [language]; the clip ends at the stated end position.
- **VOICE:** paste the named voice block of every character who speaks in this shot, word for word from Stage 1c, and nothing for characters who stay silent. Tag each dialogue line `[NAME] says: "..."` and tie it to that character's mouth and position in frame (`the woman on the left speaks this line; the man on the right stays silent with lips closed`). With two speakers, add the contrast note and the line `two clearly different voices, never blended, never swapped; each line is spoken only by its tagged character`. In TOP PRIORITY, name who speaks and in which voice.
- **CHARACTER:** identical anchor wording in every prompt; outfit identical across the whole series unless the story changes it (then state it once, and carry it).
- **SET LOCK:** copy, word for word, the SET INVENTORY lines for the objects visible from this shot's angle (the same wording used in the stills), then close with: `Nothing in the room changes color, material, design, size or position; no object appears, disappears or duplicates; wall art stays exactly where it is; devices keep the same generic design and color with no logo. Only the scripted prop beats move anything.` Never add an object that isn't in the inventory. To save length, list only the objects that are actually in frame for this angle, but never reword them.
- **RELIGHT:** the Ingredient and sheets are studio-lit, so discard their lighting. Name the key light and direction (taken from the location kit), the fill, one color bounce from a named surface, and contact shadows. Close with: `must look physically present and photographed in the location, never a cut-out pasted from a background; never brighter than the environment.` Add a LIGHT STABILITY line when the light must not change (`the lighting state is constant, not a time-lapse`).
- **CAMERA:** state the angle ID's position in words (e.g. `left 45 degrees, medium framing`), not just the ID. Use living camera language: settle-wobble, slight casual tilt, one autofocus breath, handheld micro-sway. Angle changes inside a clip are motivated by the character's own movement, never by cuts.
- **ACTING TASK:** direct an invested task, not results. SCENE DIRECTION, MOTIVE, GOAL, OBSTACLE, TACTIC (eye-work as action), then one beat per dialogue phrase. Safety line: gaze engaged, natural blink cadence, never glassy. No emotion adjectives as instructions.
- **Props:** any prop that moves exists from frame one, with a PROP RULE (`does not appear, disappear or change design; moves only in the scripted beat`).
- **Other people:** edges of frame, soft-blurred, faces never visible. Screens: illegible and generic.
- **No-IP:** no brands, logos, plates, readable signage, copyrighted music. Modest fully-clothed styling.
- **Audio:** dialogue only from the quoted line, `lips completely still when there is no dialogue, no added words, no other voices` (with two speakers: `no voices other than [A] and [B]; a character's lips move only on their own line`); 3 to 5 specific diegetic ambient sounds ducked under the voice; no music. On-screen text: none (added in post).
- **SHOT BREAKDOWN:** timed beats (0.0 to 1.0s ..., final beat for the 1 second tail). Last frame must equal the stated end position so the next shot can continue from it.
- **Continuation shots:** open with `CONTINUE THE VIDEO from the last frame of the attached reference clip, seamlessly, with no visual reset of any kind.` Do not re-describe framing, light or location that the reference already carries; keep TOP PRIORITY, REFERENCE KEY, resume line, ACTING TASK, minimal physics, audio, breakdown.

Put the critical identity, language and location rules in the FIRST paragraph. Keep each prompt tight; if it grows long, shorten the lowest-value sections (Physics, Technical) first.

## Stage 5: Continuity check

Before handing over, run this checklist and report fixes in one short list:

1. Every shot ≤ 8 seconds, speech ≤ ~6.5 seconds.
2. Every consecutive pair is the same angle or a neighbor on the ring.
3. Each shot's start position equals the previous shot's end position.
4. Anchors, voice block and outfit wording are identical across all prompts.
4a. Each character's voice block is identical in every shot they speak in, no shot carries the voice block of a character who doesn't speak in it, every line is tagged with its speaker, and the cast sheet still shows three axes of contrast between every pair.
5. Light direction and time of day identical across all prompts.
6. No prop appears or disappears between shots.
7. Language line present in every prompt.
8. SET LOCK lines are word-for-word identical across prompts: every device has the same color, finish and generic design (no logo); wall art has the same count, frame and position; no new object appears in any still or shot.
9. Each shot's starting prop state equals the previous shot's ending prop state (laptop, mug, bottle, door, curtain), and any difference from the angle still is declared in TOP PRIORITY.

Also give the **generation order** (the order to run in Flow) and a reminder of which assets to attach to each shot.

## Known failure to fix

| Symptom | Fix |
|---|---|
| Pasted-sticker character | Strengthen RELIGHT: key direction, color bounce, contact shadows |
| Face drifts between shots | Attach the Ingredient to every shot; identical anchor wording; callout `matches @image1 in every detail` |
| Room changes between shots | Always attach the matching angle still; add `same room, same layout, same objects as @image2`; reroll the still if the objects drift |
| Voice sounds different | Paste the voice block verbatim; keep accent qualifiers; keep the language line |
| Two characters sound alike, or one voice turns into the other | Widen the voice cast sheet (pitch two steps apart, different pace and timbre); add the contrast note; split the dialogue into one speaker per shot |
| A line comes out of the wrong mouth | Tag the line by name and screen position; state that the silent character's lips stay closed; put the speaker's face toward camera |
| Objects change color, design or position between shots (laptop turns black, a print moves, a plant multiplies) | SET INVENTORY pasted verbatim in every still and shot prompt; exact counts; one named color and finish per object; position relative to a named landmark; attach the matching angle still; reroll the offending still |
| Jumpy cuts | Neighbor-only rule; add a bridge shot; end each shot in the next shot's start position |
| Prompt tail ignored | Move critical items to the first paragraph; trim to ~3500 characters |
| Too polished, ad-like | Alive camera language; never "tripod" |
| Dead, glassy eyes | ACTING TASK with eye-work and the blink safety line |
| Sunrise or sunset time-lapse | LIGHT STABILITY line |
| Speech in the wrong language | `speaks ONLY [language]` in TOP PRIORITY and Audio |
| Dialogue doesn't fit 8s | Cut words or split the line into two shots |
