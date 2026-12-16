WORKER ASK — answer before any dispatcher wake or time note.
{% for q in questions %}
Worker: {{ q.worker }}
Question: {{ q.question }}
Proposed default: {{ q.proposedDefault | default('') }}
Write agent://{{ q.worker }} with `Answer to {{ q.id }} [{{ q.questionId }}]: <answer>` (an explicit reject is also an answer). Prose, unrelated tools, and re-dispatch do not answer this ask.
{% endfor %}
