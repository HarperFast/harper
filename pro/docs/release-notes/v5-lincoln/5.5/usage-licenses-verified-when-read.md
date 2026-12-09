---
section: 'Licensing'
---

### Usage Licenses Are Verified When Read

A usage license's signature was checked when the license was installed, and only its decoded fields were stored. Harper now stores the signed license with the block and checks the signature again each time licenses are read. The limits, region and expiration that decide the active license, and that `get_usage_licenses` returns, come from the signed license. A block whose stored license does not verify is ignored, and a warning is logged.

Blocks installed by an earlier release have no signed license stored and keep working as before. Installing a block again, through `install_usage_license` or the `licenses` directory, stores its signed license, writes the signed fields over any stored ones that differ, and keeps the consumption counts. That is how these blocks get their signed license. The `licenses` directory is read at every start, so blocks installed from files are updated by the upgrade itself.
