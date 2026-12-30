"""One line per module and every failure, from the JUnit XML files under a checkout. Usage: junit-summary.py <dir>"""
import glob, sys, xml.etree.ElementTree as ET
from collections import Counter
total = Counter(); bad = []
for f in glob.glob(sys.argv[1] + "/**/build/test-results/**/*.xml", recursive=True):
    module = f.split("/build/")[0].split("/")[-1]
    for c in ET.parse(f).getroot().iter("testcase"):
        fail = c.find("failure") if c.find("failure") is not None else c.find("error")
        total[module, "failed" if fail is not None else "skipped" if c.find("skipped") is not None else "passed"] += 1
        if fail is not None: bad.append(f"{module} {c.get('classname').split('.')[-1]}.{c.get('name')}: {(fail.get('message') or fail.text or '')[:700]}")
for k in sorted(total): print(*k, total[k])
print(); print("\n".join(bad) or "no failures")
