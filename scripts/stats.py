"""Collects reach figures for a decision report: site visitors (D1) and Facebook/Instagram post performance.
Writes stats.json. Read-only: only SELECT queries and Graph API GET requests."""
import json, os, subprocess, urllib.request, urllib.parse

out = {}

def d1(sql):
    r = subprocess.run(["npx", "wrangler", "d1", "execute", "derbericht", "--remote", "--json", "--command", sql],
                       capture_output=True, text=True)
    try:
        return json.loads(r.stdout)[0]["results"]
    except Exception:
        return {"error": (r.stderr or r.stdout)[-400:]}

out["visits_daily"] = d1("SELECT day, visitors, views FROM visits_daily ORDER BY day")
out["visitors_recent"] = d1("SELECT day, COUNT(*) v, SUM(views) pv FROM visitors GROUP BY day ORDER BY day")
out["ref"] = d1("SELECT COALESCE(ref,'(direkt)') ref, COUNT(*) n FROM visitors GROUP BY 1 ORDER BY n DESC LIMIT 25")
out["country"] = d1("SELECT COALESCE(country,'?') c, COUNT(*) n FROM visitors GROUP BY 1 ORDER BY n DESC LIMIT 10")
out["device"] = d1("SELECT COALESCE(device,'?') d, COUNT(*) n FROM visitors GROUP BY 1 ORDER BY n DESC")
out["entry"] = d1("SELECT COALESCE(entry,'?') e, COUNT(*) n FROM visitors GROUP BY 1 ORDER BY n DESC LIMIT 15")
out["views_per_visitor"] = d1("SELECT views, COUNT(*) n FROM visitors GROUP BY views ORDER BY views LIMIT 12")
out["pages_30d"] = d1("SELECT CASE WHEN path LIKE '/story/%' THEN '/story/*' WHEN path LIKE '/karte/%' THEN '/karte/*' ELSE path END p, SUM(n) n FROM page_daily GROUP BY 1 ORDER BY n DESC LIMIT 15")
out["reactions"] = d1("SELECT substr(day,1,7) m, SUM(n) n FROM reaction_log GROUP BY 1 ORDER BY 1")
out["newsletter_like"] = d1("SELECT COUNT(*) n, MIN(day) first FROM page_daily")

TOKEN = os.environ.get("META_PAGE_TOKEN", "")
def graph(path, **params):
    params["access_token"] = TOKEN
    url = f"https://graph.facebook.com/v26.0/{path}?{urllib.parse.urlencode(params)}"
    try:
        return json.load(urllib.request.urlopen(url, timeout=30))
    except urllib.error.HTTPError as e:
        return {"error": e.read().decode()[:300]}
    except Exception as e:
        return {"error": str(e)[:300]}

page, ig = os.environ.get("META_PAGE_ID", ""), os.environ.get("IG_USER_ID", "")
out["fb_page"] = graph(page, fields="name,followers_count,fan_count")
out["ig_user"] = graph(ig, fields="username,followers_count,media_count")
out["fb_page_insights"] = graph(f"{page}/insights", metric="page_impressions_unique,page_post_engagements,page_views_total", period="days_28")

posts = json.load(open("social/posted.json"))["posts"]
fb, igm = [], []
for p in posts[-60:]:
    if p.get("facebook"):
        r = graph(p["facebook"], fields="created_time,reactions.summary(true).limit(0),comments.summary(true).limit(0),shares")
        r["insights"] = graph(f"{p['facebook']}/insights", metric="post_impressions_unique,post_clicks,post_media_view")
        r["kind"], r["title"] = p.get("kind"), p.get("title", "")[:70]
        fb.append(r)
    if p.get("instagram"):
        r = graph(p["instagram"], fields="timestamp,like_count,comments_count")
        r["insights"] = graph(f"{p['instagram']}/insights", metric="reach,views,saved,shares")
        r["kind"], r["title"] = p.get("kind"), p.get("title", "")[:70]
        igm.append(r)
out["fb_posts"], out["ig_posts"] = fb, igm
json.dump(out, open("stats.json", "w"), ensure_ascii=False, indent=1)
print("ok", len(fb), len(igm))
