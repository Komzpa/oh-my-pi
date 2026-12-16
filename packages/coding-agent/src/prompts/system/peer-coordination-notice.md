{% if refusal %}Handover refused: resolve these shared resources before submitting again.{% endif %}
{% for update in updates %}
Peer {{update.kind}}: agent://{{update.peer}}{% if update.task %}; task={{update.task}}; scope={{update.scope}}{% endif %}{% if update.resource %}; resource={{update.resource}}. Agree with this peer before handing back. Send a direct message and receive its reply, or include deconfliction: [{peer: "{{update.peer}}", resource: "{{update.resource}}", agreement: "what you agreed"}] with your yield.{% endif %}
{% endfor %}
{% if omitted %}{{omitted}} more peer changes omitted.{% endif %}
Peer messages do not release declared writer ownership. The lead must still resolve known overlap before dispatch.
