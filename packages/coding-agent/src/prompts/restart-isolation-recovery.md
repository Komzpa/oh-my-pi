Isolated workers need re-dispatch after restart. Their work was saved before teardown:
{% for worker in workers %}
- {{worker.name}} (worker {{worker.id}}; {{worker.row}}): {{worker.snapshotPath}}. Original workspace: {{worker.cwd}}.
{% endfor %}
Restore the snapshot into an isolated workspace and re-dispatch the assignment from its persisted transcript. Do not silently drop these rows.
