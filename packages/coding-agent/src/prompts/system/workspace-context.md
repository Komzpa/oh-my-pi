{% if includeWorkspaceTree %}
{% if workspaceTree.rendered %}
<workspace-tree>
Working-directory layout: newest mtime first; depth ≤ 3.
{{workspaceTree.rendered}}
{% if workspaceTree.truncated %}
{% if "glob" in tools and "read" in tools %}Some entries elided to shorten tree — use `{{toolRefs.glob}}`/`{{toolRefs.read}}` to drill in.{% endif %}
{% endif %}
</workspace-tree>
{% endif %}
{% endif %}
