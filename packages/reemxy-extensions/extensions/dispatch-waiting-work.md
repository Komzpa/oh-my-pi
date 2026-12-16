Some rows wait on running work, with {{ capacity }} worker slots available in the configured pool. Inspect their dependencies once for independently useful work.
{% if waitingRows %}
Waiting rows on the chain that sets the ETA, in order:{{ waitingRows }}
{% endif %}
A dependency is real when the row consumes another row's output. For contention, identify the actual shared resource; use disjoint paths or separate instances only where repository policy and measured capacity permit. Preserve exclusive live targets and one Git writer.
Split only a real deliverable that can proceed independently while preserving the user's acceptance. Keep tests, fixtures, intake repair and bookkeeping within their outcome row unless they are themselves requested deliverables. Free slots do not require more rows, a checker hierarchy or another attempt at delivered work.
If every remaining criterion needs the running result, retain its owner and wait on that result with a bounded checkpoint. Reconcile the live owner, delivered artifact and existing verdict before any retry. Do not repeat an unchanged replanning demand. Use the current-state table in skill://chief-of-staff.
