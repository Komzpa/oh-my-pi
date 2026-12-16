{% for item in churn %}
CHURN: {{ item.row }} ({{ item.reestimates }} re-estimates, {{ item.failures }} failed attempts). Change approach now: split or cut scope, parallelize independent work, or escalate the acceptance failure. Do not retry the same approach.
{% endfor %}
{% if slipped %}
PLAN SLIPPED by {{ slipMinutes }}m against the anchored deadline. Replan now: split/cut/parallelize the remaining rows or escalate.
{% for item in questions %}
URGENCY: {{ item.worker }} is blocked on the lead: {{ item.question }}. Answer this question now within existing authority, or escalate the exact permission needed. Waiting alone does not recover the slip.
{% endfor %}
{% endif %}
