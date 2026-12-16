0 workers running while {{ count }} rows need one: {{ rows }}.
{% if conflicts %}{% for item in conflicts %}Dispatch blocked for {{ item.row | tojson }}: {{ item.reason | default('') }}
{% endfor %}Read and todo view stay allowed. Follow the blocking row's NEXT ACTION before dispatching again.
{% else %}NEXT ACTION: dispatch with task {context:"Staff the listed rows",tasks:[{task:<exact row title above>,solutionSpace:<bounded output and acceptance>}]}. Read and todo view stay allowed.{% endif %}
