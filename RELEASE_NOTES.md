# Rthoptera Desk 0.9.14

## Fixed: selection tables matched to the wrong recording

- In Multi-Mean Spectra (label classes from selection tables), a recording name containing a dot,
  such as `Ch. intermedius Khabarovsky Krai…`, was cut at the dot when tables were matched to
  recordings. A loose fallback could then put the table's selections on another recording whose
  name started the same way, so their spectra were measured on the wrong audio. **Class spectra
  made in 0.9.13 from several tables should be checked.**
- Names now match when identical apart from the extension, capitals, spaces and punctuation; a
  partial match is used only when exactly one loaded recording fits. The table card names the
  recordings each table was matched to, warns about names that match none, and its drop-down can
  put a table on any recording.

## Multi-Mean Spectra: power spectral densities

- Each spectrum is now a Welch power spectral density (Hann windows overlapping by half, power per
  Hz) instead of averaged magnitudes without overlap (seewave's `meanspec`). Recordings with
  different sampling rates can be averaged and compared. Figures and CSV files differ from those
  of earlier versions.
- New settings: **Average windows** (mean or median), **Normalise** (unit area or peak, over the
  frequency range shown), **Average over** (recordings, a table column such as a specimen ID, or
  selections), **Scale** (linear or dB).

## Difference PSD

- A − B, frequency by frequency, below the spectra: in dB or linear, with a 95% interval for each
  frequency (Welch t) and colour only where the interval excludes zero. A floor keeps background
  noise from producing huge differences.
- **Paired**: when A and B come from the same recordings or specimens (e.g. two sections of a
  rivalry song), the difference is taken within each one and averaged, with a one-sample t
  interval.
- The interval is per frequency and not corrected for the number of frequencies: read broad bands,
  not isolated spikes.

## Label assistant

- Labels the remaining selections from a few labelled by hand, using timing and envelope only
  (never the spectrum, so spectral comparisons stay fair). Reports its leave-one-out accuracy,
  leaves uncertain selections for you (key `U` steps to them), labels nothing below 80% accuracy,
  and records the label source and confidence in the labelled table.

## Also in Multi-Mean Spectra

- **Order and groups**: move whole labels in the plotting order; pool labels into groups
  (S1A, S2A → A), with a suggestion from the label names.
- **Brushed stretches**: label buttons over the oscillogram; **Save as annotations** writes a Raven
  selection table in one step, with optional **Label layers** (e.g. Specimen and Type columns);
  optional legend on the waveform.
- **Brushed stretches and label classes are drawn alike**: **Draw spectra as** lines or filled
  areas, and the **±1 SD band**, in both modes (brushed mode now starts with lines).
- **Label bars**: one row per table in the viewer and the figure, overlapping selections drawn
  on top of each other; brushed stretches can show the same labelled bars under the waveform.
- **Export**: one Download button with ticks for figures, formats (PNG, SVG, CSV) and
  **Single figure** (the figures stacked in one file).
- The selection viewer shows which recording of how many it displays, with buttons to step
  through them.

## Recording metadata

- **From result tables…** (Recording metadata window) reads the metadata of earlier Temporal or
  Spectral Analysis exports back into the loaded recordings, matched by their `source_file`
  column, so a recording analysed again keeps its Specimen ID, species, temperature and the rest,
  including corrections made in Excel.
- Importing a pulse, motif or envelope-peak table into a recording now offers to fill the
  recording's metadata from that table, when it differs.

## Summary Analysis

- The variable ranking adds ω² (η² corrected for small samples), the ANOVA F, its p value and the
  Holm-corrected p value, with a tooltip for each.

# Rthoptera Desk 0.9.13

## Crest factor within each echeme

- Three new columns on the **Motifs** sheet of Temporal Analysis, from the `crest_db` of the
  motif's pulses:
  - `crest_sd_db`: their standard deviation, in dB;
  - `crest_range_db`: highest minus lowest crest;
  - `crest_trend_db`: the fitted change from the first pulse to the last (least squares against
    pulse position scaled 0–1, so motifs of different lengths compare). Positive = the pulses
    become more impulsive through the motif.
- Empty for motifs of fewer than 4 pulses. Recompute and export again to add them to existing
  recordings. Summary Analysis offers them as Motifs variables; they are not temperature-adjusted
  and not in the suggested set.
- Crest factor depends on filtering, MP3, analog tape and clipping, so compare absolute
  `crest_db` values only between recordings made and processed alike. The within-motif columns
  are less affected. The manual (section 7) explains this.

# Rthoptera Desk 0.9.12

## Summary Analysis: no more empty observations

- **Fixed:** an observation with no value for any ticked variable was filled with the mean of
  every variable. It sat exactly at the centre of the PCA (2D and 3D) and was counted in every
  result. It is now left out of the PCA, the variable ranking, **Drop near-duplicates**,
  **PERMANOVA**, **clustering**, the **leave-one-out test** and the **species profiles**, and
  the status line names it with its species. Results that included such observations differ from
  those of earlier versions.
- **New warning:** with observations by specimen, a recording whose sheets carry different
  Specimen IDs (for example `CHOTAT_01` in Pulses and `CHATAT_N1` in Motifs) is split into
  several observations, some without the ticked variables. Summary Analysis now lists each such
  recording and its IDs. Correct them on the file cards in Summarize, or in the tables.

# Rthoptera Desk 0.9.11

## Spectral Analysis and Temporal Analysis now agree

- **Same method in both modules.** Spectral Analysis now measures with a window of exactly
  1/resolution, zero-padded 4×, as Temporal Analysis does, instead of the next power-of-two FFT.
  The same span at the same resolution gives the same numbers in both modules (for example
  `q_20db`). Spectral Analysis results differ from those of earlier versions.
- **Measure res. follows Temporal Analysis.** With **Follow Temporal Analysis** ticked (the
  default), pulse and motif selections sent from Temporal Analysis are measured at their own
  level's resolution, and other selections at the resolution of the level chosen under
  **Apply as**. Untick it to type a resolution that measures every selection. The new column
  `spec_level` says which setting measured each row.

## Column names

- Spectral Analysis uses the column names, and the column order, of Temporal Analysis.
  `freq_min_khz` / `freq_max_khz` are now `freq_min_20db_khz` / `freq_max_20db_khz`, and the
  detection row number is `selection` (was `n`). Selection rows also report `spec_spread_khz`,
  `spec_skew`, `spec_kurt`, `spec_signal_ms`, `spec_res_hz` and `spec_bin_hz`.
- The recording metadata columns (source file, specimen, species, place, date, recorder…) are now
  on the right of every table in both modules, after the measurements.
- Scripts that read `freq_min_khz`, `freq_max_khz`, `n` or `measure_fft` from Spectral Analysis
  exports need updating.

## Settings saved with the results

- Temporal Analysis **Export All (Excel)** adds a **Parameters** sheet: every setting used
  (spectral resolutions, edge pad, peak detection, local floor, Amplitude Detector, grouping), the
  sample rate and the program version, as they were when the metrics were computed.
- The Spectral Analysis **Info** sheet records the resolution settings and `measure_res_mode`.
- Summarize ignores both sheets when merging workbooks.

## Temporal Analysis layout

- The tab scrolls as one page, so **Detection parameters** no longer shrinks to a sliver when the
  results appear.
- Detection parameters, **Envelope plot**, **Results** and **Selections** each have a
  **Show** / **Hide** bar. Folded, a line under the bar lists what the section holds; click it to
  open the section. Each section remembers whether it was left open, and Detection parameters is
  open the first time.
- The results table can be made taller by dragging its lower edge.

## Manual

- User Manual 0.9.11: what changed (section 1.3), the spectral method (sections 7.3 and 8.3) and
  the output columns (section 16).
