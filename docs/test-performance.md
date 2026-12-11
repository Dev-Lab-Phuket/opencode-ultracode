# Test performance

The full gate builds native artifacts once and reuses verified artifacts across isolated test workers. Static checks and units overlap; security resource-limit probes run separately to avoid compiler contention. Integration and host files run in parallel, while artifact-replacement and resource-sensitive probes run exclusively.

Disposable hosts use independent temporary roots, databases, credentials, ports and HOME/XDG directories. A stopped empty-host cache template reduces startup overhead without sharing databases or user configuration. Restart tests retain only their own fixture root.

Use `ULTRACODE_TEST_WORKERS=1` to diagnose scheduling sensitivity. Keep bounded polling and negative observation windows; do not skip assertions, increase production resource limits or retry failing tests to improve gate timing. See [testing](testing.md) for profiling commands and runner controls.
