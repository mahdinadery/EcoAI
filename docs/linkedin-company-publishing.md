# اتصال OAuth برای انتشار در صفحهٔ شرکت LinkedIn

این مرحله زیرساخت امن اتصال را اضافه می‌کند؛ **هنوز هیچ پستی منتشر نمی‌شود**. انتشار واقعی فید در گام بعد، پس از تأیید scopeهای اپ و مشخص‌شدن شناسهٔ صفحهٔ شرکت، به مسیر ارسال اضافه خواهد شد.

## Redirect URI

EcoAI روی Next.js است و مسیر callback آن این است:

```text
/api/integrations/linkedin/callback
```

URI کامل برابر است با:

```text
https://<دامنهٔ عمومی EcoAI>/api/integrations/linkedin/callback
```

از دامنهٔ واقعی سرویس مستقرشده استفاده کنید؛ مقدار نمونهٔ workflow یا آدرس preview را جای دامنهٔ production نگذارید. URI کامل را هم در `LINKEDIN_REDIRECT_URI` سرور و هم در LinkedIn Developer Portal → اپ → **Auth** → **Authorized redirect URLs** دقیقاً یکسان ثبت کنید. مسیر، پروتکل، پورت و slash انتهایی باید تطابق داشته باشند. برای deployment، HTTPS لازم است.

## متغیرهای سرور

در secret/environment settings میزبان تنظیم شوند، نه در مرورگر، Git یا چت:

- `LINKEDIN_CLIENT_ID`
- `LINKEDIN_CLIENT_SECRET`
- `LINKEDIN_REDIRECT_URI`
- `LINKEDIN_SCOPES` — نام scopeهای واقعاً تأییدشده برای اپ، جداشده با فاصله. انتشار در صفحهٔ شرکت معمولاً به مجوز سازمانی انتشار مانند `w_organization_social` نیاز دارد.
- `LINKEDIN_TOKEN_ENCRYPTION_KEY` — کلید ۳۲‌بایتی Base64؛ نمونهٔ تولید: `openssl rand -base64 32`. این کلید را جدا و امن نگه دارید؛ از دست‌دادنش توکن ذخیره‌شده را غیرقابل‌خواندن می‌کند.
- `ADMIN_ACCESS_KEY` — اتصال LinkedIn عمداً در صورت تنظیم‌نبودن این کلید fail-closed است.

## آغاز اتصال

بعد از استقرار نسخه‌ای که این مسیرها را دارد و تنظیم متغیرها، با نشست مدیریتی فعال، این مسیر را باز کنید:

```text
https://<دامنهٔ عمومی EcoAI>/api/integrations/linkedin/connect
```

اتصال از OAuth `state` تصادفی و کوتاه‌عمر استفاده می‌کند. callback کد را سمت سرور با Client Secret مبادله می‌کند و access/refresh token را با AES-256-GCM در جدول `linkedin_connections` ذخیره می‌کند. API هیچ‌وقت خود توکن‌ها را برنمی‌گرداند. وضعیت اتصال و scopeهای درخواستی (نه تأیید قطعی از سمت LinkedIn) در این مسیر قابل بررسی است:

```text
/api/integrations/linkedin/status
```

## محدودیت این مرحله

توکن access فعلی را در درخواست یا پیام نفرستید؛ OAuth مسیر امنی برای اتصال مجدد است. برای انتشار پست واقعی، علاوه بر scopeهای تأییدشده، باید شناسهٔ سازمان/صفحه (URN) و نسخهٔ API مورد استفاده تنظیم و endpoint انتشار به جریان محتوا افزوده شود. LinkedIn ممکن است scope را فقط پس از تأیید محصول/API در اپ فعال کند.
