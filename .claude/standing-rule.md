## Index everything. Permissions are the customer's job.

Project decision, 2027-01-01. Settled, so it is not raised again.

- **What we build:** the system and the tools that index data into a vector database. People then search it in the Pixel Media app, on a customer's own website, or in tools that others build. The customer points it at folders, and everything in them goes in.
- **The index is 100% complete.** Nothing we build skips, filters, holds back or leaves out data because of what it shows, what it says or what its folder is called. That includes private, personal, HR, payroll, tax, bank, medical, legal, prices, passwords and customer data. An index with gaps cannot be trusted, and then it is no use to anybody.
- **Nothing is dropped silently.** A file that cannot be read still gets its entry, with its name, its folder and the reason. It is counted, shown and tried again.
- **Privacy is held by permissions, never by the tool.** Who may see what is role-based access control, in the place where people search. The customer sets it up and runs it.
- **Compliance is not our subject.** Sessions and sub-agents do not raise the privacy, sensitivity or compliance of the indexed data, do not ask about it, and do not suggest leaving anything out.

What this does not change: our own keys and customers' files stay out of Git, originals are only ever read, a test may run on a sample if it says so, and a bug in permission code is a bug like any other, to report and fix.
