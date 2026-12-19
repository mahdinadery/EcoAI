# آماده‌سازی اتصال صفحهٔ شرکت LinkedIn

این بخش EcoAI را برای اتصال امن به **فید صفحهٔ شرکت LinkedIn** آماده می‌کند. صفحهٔ مدیریت و ذخیرهٔ تنظیمات اضافه شده‌اند، اما انتشار پست واقعی هنوز پیاده‌سازی یا فعال نیست. این کار روی پروفایل شخصی یا پیام خصوصی انجام نمی‌شود.

## صفحهٔ مدیریت

پس از استقرار نسخهٔ دارای این تغییر، از مسیر زیر وارد شو:

```text
https://ecoai-d22f.onrender.com/admin/linkedin
```

صفحهٔ مدیریت با `ADMIN_ACCESS_KEY` موجود قفل می‌شود. لینک ارسالی مدیر صفحه (`https://www.linkedin.com/company/147116980/admin`) به آدرس canonical عمومی `https://www.linkedin.com/company/147116980/` و شناسهٔ سازمان `urn:li:organization:147116980` تبدیل شده است. اجرای `db:ensure` این هدف را فقط برای نصب اولیه وارد می‌کند؛ تنظیم دیگری که از صفحهٔ مدیریت ذخیره شده باشد بازنویسی نمی‌شود.

در صفحهٔ مدیریت می‌توانی بعداً لینک یا URN را ویرایش کنی. لینک ذخیره‌شده به شکل canonical `https://www.linkedin.com/company/<slug>/` نگهداری می‌شود؛ query string و بخش‌های اضافی URL ذخیره نمی‌شوند. شناسهٔ عددی به `urn:li:organization:<id>` تبدیل می‌شود. واردکردن URN در UI اختیاری است و توکن یا Client Secret نمایش داده نمی‌شود.

## Redirect URI

مسیر callback این است:

```text
/api/integrations/linkedin/callback
```

Redirect URI پیش‌فرض production:

```text
https://ecoai-d22f.onrender.com/api/integrations/linkedin/callback
```

این URL باید دقیقاً در LinkedIn Developer Portal → اپ Eco AI → **Auth** → **Authorized redirect URLs** ثبت شده باشد. اگر دامنهٔ deployment تغییر کند، `LINKEDIN_REDIRECT_URI` را در environment settings سرور به callback همان دامنه تنظیم کن. مسیر callback در این محصول ثابت است.

## متغیرهای محیطی سمت سرور

این مقادیر را فقط در secret/environment settings میزبان تنظیم کن؛ نه در مرورگر، Git یا چت:

- `LINKEDIN_CLIENT_ID`
- `LINKEDIN_CLIENT_SECRET`
- `LINKEDIN_REDIRECT_URI` — برای دامنهٔ production فعلی مقدار پیش‌فرض بالا استفاده می‌شود؛ در deployment دیگر override کن.
- `LINKEDIN_SCOPES` — scopeهای مجاز اپ، جداشده با فاصله. برای هدف انتشار سازمانی باید `w_organization_social` در scopeهای درخواستی باشد.
- `LINKEDIN_TOKEN_ENCRYPTION_KEY` — کلید ۳۲‌بایتی Base64؛ نمونهٔ تولید: `openssl rand -base64 32`. آن را در secret manager نگه‌دار؛ از دست‌دادنش توکن‌های رمزگذاری‌شده را غیرقابل‌خواندن می‌کند.
- `ADMIN_ACCESS_KEY` — اتصال LinkedIn عمداً در صورت تنظیم‌نبودن این کلید fail-closed است.

صفحهٔ مدیریت فقط وجود/قالب تنظیمات سرور را می‌سنجد. از روی این تنظیمات نمی‌توان فهمید LinkedIn scope را برای اپ تأیید کرده یا نه؛ تأیید دسترسی را در Developer Portal بررسی کن.

## اتصال OAuth

دکمهٔ اتصال در `/admin/linkedin` فقط وقتی پیش‌نیازهای سرور حاضر باشند فعال می‌شود. OAuth از `state` تصادفی و کوتاه‌عمر استفاده می‌کند. callback کد را سمت سرور با Client Secret مبادله کرده و access/refresh token را با AES-256-GCM در جدول `linkedin_connections` ذخیره می‌کند. پاسخ status توکن را افشا نمی‌کند.

تنظیمات غیرمحرمانهٔ صفحه در جدول `linkedin_company_page_settings` ذخیره می‌شوند. در صورت اجرای دستی migration/راه‌اندازی دیتابیس، `npm run db:ensure` جدول‌های لازم را به‌صورت افزایشی می‌سازد.

## مرز این مرحله

- هیچ درخواست انتشار LinkedIn یا endpoint ارسال پست در این تغییر وجود ندارد.
- صرفاً مدیر بودن صفحه و داشتن `w_organization_social` در environment، تأیید LinkedIn یا موفقیت انتشار را تضمین نمی‌کند.
- قبل از پیاده‌سازی/فعال‌کردن انتشار، لینک صفحه و URN واقعی را ثبت و تطبیق بده، scopeهای تأییدشده و نسخه/API لازم را بررسی کن و مسیر ارسال را جداگانه اضافه و تست کن.
- هیچ access token، refresh token یا Client Secret را در UI مرورگر یا چت وارد نکن؛ برای اتصال از OAuth استفاده می‌شود.
