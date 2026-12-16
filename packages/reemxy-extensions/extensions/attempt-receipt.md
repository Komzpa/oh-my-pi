{% if missing %}Refused: re-dispatch of {{ row }} has no previous attempt findings. Recover its latest receipt before starting another worker.{% else %}
Latest previous attempt receipt for this same row: {{ row }}
{{ receipt }}
These findings supersede stale premises in the brief. Inspect what already exists before changing it. Continue from the receipt; reproduce the failed check and settle the open question. Do not restart completed work or silently pick a side of a contract conflict.
{% endif %}
