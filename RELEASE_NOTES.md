# Rthoptera Desk 0.9.9

Preprocessing can now select and edit regions of the **spectrogram**, not only stretches of time:
draw a region around a sound, then lower it, raise it or replace it with the recording's own
background noise. Voice notes uses the same machinery to remove a spoken note while keeping the
insect song under it. The views now show the real level of a recording by default.

## Preprocessing: spectral selection

- **Selection tools.** Besides **Time**, the Selection box has **Rect**, **Lasso**, **Brush**
  and **Curve** (click points that join into a smooth closed shape, like PowerPoint's curve
  tool). `Shift` adds a shape to the selection.
- **Lasso → Anchor to 0 kHz.** The stroke becomes the top edge of the shape, which always
  reaches down to 0 kHz; moving back erases the stroke.
- **Hand tool.** Click a shape to choose it (`Shift`/`Ctrl`-click for more), drag chosen shapes
  to move them, `Delete` removes them. Gain and Vanish then act on the chosen shapes only.
- **Gain fader** (−60 to +12 dB) for the spectral selection, the time selection or the whole
  recording. Time selections get 3 ms ramps at their edges.
- **Vanish** also works on a spectral selection: only that region of time × frequency becomes
  matched background noise; other sound at the same time is left exactly as it was.

## Level display

- **Absolute level** (playback bar, on by default): the waveform's full height is 0 dBFS and
  the spectrogram's brightest colour is a full-scale tone, so a recording that is too soft looks
  soft. Untick it for the old fit-to-recording views.
- **Level axis** on the waveform in Preprocessing, as **Relative** (±1 = full scale) or **dBFS**.

## Frequency drop in kHz

- Set as **Scale** — move one frequency to another (e.g. 40 → 30 kHz), keeping harmonic ratios —
  or **Shift** — subtract a fixed number of kHz from every frequency, like a heterodyne bat
  detector. Both in Edit audio and in the playback bar's listening-only Freq drop.

## Voice notes

- **Select voice** outlines the voice itself on the spectrogram — the cells where it rises above
  the recording's background — so steady insect song in the same stretch stays outside the
  outline. **Vanish voice** replaces that outline with matched background noise, as one Undo step.
  A **contour** setting (tight / normal / wide) sets how much fainter voice is taken in.
- **Removed:** transcription with Whisper (and its model download) and the Voice Notes Protocol
  ("Read as metadata…"). A Whisper model downloaded earlier is no longer used.

## Plotting

- **Osc. Zoom, Auto-coded Oscillogram and Multi-Mean Spectra** follow the active recording in
  the Loaded Audio pane; **Osc. Stack** and **Merge recordings** add the checked recordings. No tab
  has its own file list any more. A tab with unsaved work asks before switching recording.
- **Multi-Mean Spectra:** reorder the brushed selections (▲/▼) to set the plotting order; a
  colour picker for every label in both modes, with a recommended ten-colour colour-blind-safe
  palette (Tableau Colorblind 10), R/G/B and hex fields, a pick-from-screen eyedropper and Copy.

## Manual

The user manual (0.9.9) describes all of the above (sections 1.3, 6.2, 6.5, 8.1 and 10).
