{% if red %}
Staff or verify {{ first }}: ready work lacks a distinct running worker.
{% for item in red %}
- {{ item.content }}{% if item.owner %} (owner={{ item.owner }} is not running){% endif %}: {% if item.completed %}verify the result and close with todo done, or set review:"user" with a visible reviewPage preview{% else %}restaff with task or reassign in todo schedule ({{ item.outcome }}){% endif %}.
{% endfor %}
Re-plan with todo schedule and measured estimates, including verification and delivery. Read returned feedback before retrying. Preserve required scope and unmet acceptance when replacing a failed approach; remove scope only when the user authorized that change.
{% endif %}
{% if preview %}
Refusing idle/wait: preview is overdue for {{ preview }}. Land the partial change in the preview checkout now, or record todo previewReason kind=deferred with a reason and deferUntil=<future Unix milliseconds>.
{% endif %}
