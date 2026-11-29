# Rthoptera Desk 0.9.7

Rthoptera Desk now works hand in hand with **Rthoptera Field** (the phone app that records the
metadata of each recording, also for a Sound Devices MixPre over Bluetooth) and **Rthoptera File
Explorer** (the desktop tool that pairs Field records with the recorder's audio and exports them).
Everything Field records about a recording now reaches every table Desk exports.

## New metadata columns in every exported table

Every table (peaks, pulses, motifs, motif sequences, spectral metrics, detections, summary,
Custom Workflow) has twelve new columns, after the existing metadata columns, so the columns
you already use keep their places:

| Column | From the Field record |
|---|---|
| `country_iso3` | three-letter country code |
| `rec_start_utc` | start of the recording in UTC (the mark time when there is no recording) |
| `utc_offset_min` | the time zone of the phone, in minutes from UTC |
| `humidity_pct`, `cloud_cover_pct`, `weather` | weather conditions |
| `temp_source` | where the temperature came from (thermometer, typed, weather service) |
| `gps_accuracy_m` | accuracy of the GPS fix |
| `elevation_source` | where the elevation came from |
| `recorder_file` | the name the external recorder gave the file (e.g. `MixPre-012.WAV`) |
| `field_record` | the name of the Field record |
| `field_notes` | the notes (several lines joined with " / ") |

They are empty for recordings without a Field record. Summarize treats them as descriptions of
the recording and never averages them.

## Reading Field records

- **A record next to the audio is applied at once.** Load `name.wav` and, if `name.json` sits
  next to it (as Rthoptera File Explorer exports them, or an unzipped Field record made with the
  phone), its metadata is applied to the recording — with the file dialog or by dragging the
  file onto the window.
- **Import Field records pairs by file name first.** A record that names its audio file — the
  external recorder's file saved by Field, or the WAV exported by File Explorer — is paired with
  the loaded recording of that name, whatever the clocks say. Recorder counters start again on
  every card, so when two records name the same file, the time decides; the other records are
  still paired by time, as before.
- **Apply** now writes all of a record's metadata, not only the session and specimen fields.

## Recording metadata window

- A new section, **From Rthoptera Field**, shows the twelve values of the active recording.
  They can be edited, and they belong to that recording only (Apply session to all does not
  copy them).
- **Save to file** writes them as a `field_record` block, in the same layout as Field's own
  records; **Load from file** reads them back, so a Field record can be loaded directly.

## Manual

Sections 1.3, 5.2 and 5.4 describe the new columns, the From Rthoptera Field section, the
External recorder mode of Field and the folders exported by Rthoptera File Explorer.
