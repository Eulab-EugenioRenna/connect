<#-- Cornice EULAB per tutte le email di Connect (codici, recupero password, verifica). Stili in linea: i programmi di posta ignorano i fogli di stile. -->
<#macro emailLayout>
<!DOCTYPE html>
<html lang="it">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"></head>
<body style="margin:0;padding:0;background:#f2f2f2;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f2f2;padding:32px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;">
<tr><td style="background:#000000;padding:22px 32px;font-family:Helvetica,Arial,sans-serif;">
<span style="color:#ffffff;font-size:18px;font-weight:700;letter-spacing:2px;">EULAB</span><span style="color:#d7ff00;font-family:Menlo,Consolas,monospace;font-size:11px;letter-spacing:3px;padding-left:12px;">CONNECT</span>
</td></tr>
<tr><td style="padding:32px;font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#111111;">
<#nested>
</td></tr>
<tr><td style="padding:18px 32px 26px;border-top:1px solid #e6e6e6;font-family:Menlo,Consolas,monospace;font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#8c8c8c;">
Un accesso, tutto l&rsquo;ecosistema EULAB
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
</#macro>
