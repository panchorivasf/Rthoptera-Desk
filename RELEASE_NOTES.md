# Rthoptera Desk 0.9.8

More of what **Rthoptera Field** and **Rthoptera File Explorer** know about a recording now
reaches every table Desk exports: the sound file's format, the species' taxonomy, and — for
captive animals — where the specimen was collected.

## New metadata columns in every exported table

After the existing metadata columns (so the columns you already use keep their places):

| Column | What it holds |
|---|---|
| `bit_depth`, `sample_format`, `channels` | the WAV's format (16 / 24 / 32, `pcm` or `float`), read from the file itself when it is loaded |
| `taxon_order`, `taxon_family`, `gbif_taxon_key` | the species' order and family, checked against GBIF in File Explorer |
| `captive` | `yes` for a recording of a captive animal (recorded away from where it was collected) |
| `collection_event` | the collection event's code (one collecting outing in File Explorer) |
| `collection_event_date` | its start/end (Darwin Core eventDate) |
| `collection_footprint_wkt` | its transect or area (Darwin Core footprintWKT) |
| `collection_uncertainty_m` | the radius around its centroid that holds it (coordinateUncertaintyInMeters) |
| `collection_locality`, `collection_country`, `collection_lat`, `collection_lon`, `collection_date`, `collector` | where, when and by whom the specimen was collected |

They are shown and edited in the **From Rthoptera Field** section of the Recording metadata
window; Save to file / Load from file keep them (the taxonomy and collection fields in the
record's `specimen` block). Summarize treats them as descriptions of the recording and never
averages them; Custom Workflow carries them as identifying columns.

## Fixed

- **Sample rate of Broadcast WAV files.** Desk read the sample rate from a fixed place at the
  start of the file. Broadcast WAVs (Sound Devices MixPre, ZOOM F-series) put a `bext` block
  there first, so a wrong rate could be read. The file's blocks are now walked to its real format.

## Manual

The user manual (0.9.8) describes the new columns (sections 1.3 and 5.2).
