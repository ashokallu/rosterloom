<h1 align="center">Rosterloom for Linux</h1>

<p align="center"><img src="assets/rosterloom.png" width="96" height="96" alt="Rosterloom"></p>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a> | فارسی</p>

Rosterloom توزیع مستقل جامعه برای برنامهٔ دسکتاپ رسمی ChatGPT در لینوکس است. این مخزن فقط کد منبع را منتشر می‌کند. فرایند ساخت بستهٔ پایدار امضاشدهٔ OpenAI را بررسی و محیط اجرایی آن را استخراج می‌کند. [پروفایل انتشار با ۲۷ قابلیت](linux-features/features.release.json)، شامل ACP، به‌صورت پیش‌فرض انتخاب می‌شود.

برای ساخت پیش‌نمایش فعلی، از برچسب [v0.1.0-preview.14](https://github.com/ashokallu/rosterloom/tree/v0.1.0-preview.14) استفاده کنید. ساخت `2026.12.14.074246` از کد توسعه روی Ubuntu 24.04 amd64 انجام شد و بستهٔ Debian آن تأیید شد. arm64 و توزیع‌های دیگر بررسی نشده‌اند. Gentoo و Nix/NixOS پشتیبانی نمی‌شوند.

در این ساخت از بستهٔ امضاشدهٔ amd64 نسخهٔ `26.1209.41427` از OpenAI استفاده شد. اگر فهرست پایدار تغییر کرده است، [راهنمای ساخت با بستهٔ بایگانی‌شده](docs/build-ubuntu-24.04.md#build-preview14-with-the-archived-openai-package) را دنبال کنید.

## نصب

پس از دریافت مخزن، [پیش‌نیازهای ساخت](docs/build-and-packaging.md#prerequisites) را بخوانید. پروفایل پیش‌فرض به Rust 1.99.1 نیاز دارد. اگر این ابزار را ندارید، پیش از اجرای اسکریپت وابستگی‌ها Rustup را نصب کنید.

```bash
git clone --branch v0.1.0-preview.14 --single-branch https://github.com/ashokallu/rosterloom.git
cd rosterloom
bash scripts/install-deps.sh
```

به‌جای عبارت داخل گیومه، برچسب انتشار یا شناسهٔ کامل commit بررسی‌شده‌ای را بگذارید که نگه‌دارنده اعلام می‌کند. شاخهٔ عمومی `main` ممکن است از این کد منبع قدیمی‌تر باشد. اگر نسخهٔ بررسی‌شده را از قبل دارید، دریافت مخزن را رد کنید و [commit آن را بررسی کنید](docs/build-ubuntu-24.04.md#2-get-the-source). ساخت به Node.js 22.12 یا جدیدتر نیاز دارد. اگر نسخهٔ سازگار `node` همراه با `npm` و `npx` در PATH باشد، اسکریپت وابستگی‌ها از همان استفاده می‌کند. این اسکریپت بسته‌ها را با گزینهٔ `--no-remove` در APT نصب می‌کند و اگر حذف بسته‌ای لازم باشد متوقف می‌شود. اگر Node.js فعلی قدیمی‌تر است، ابتدا [مراحل مربوط (انگلیسی)](docs/build-ubuntu-24.04.md#3-install-the-prerequisites) را بخوانید.

برای نخستین ساخت، [راهنمای گام‌به‌گام Ubuntu 24.04 (انگلیسی)](docs/build-ubuntu-24.04.md) را دنبال کنید. به عامل ACP یا بستهٔ ازپیش‌ساختهٔ Rosterloom نیازی نیست.

در همان پوسته، طبق [مراحل آماده‌سازی پروفایل انتشار](docs/build-and-packaging.md#prepare-the-release-profile) نسخهٔ مشخص Rust را انتخاب کنید. CLI را از منبع مشخص‌شده بسازید، ابزار scope gate مربوط به ACP را آماده کنید، و متغیرهای هش و نسخهٔ منبع را نگه دارید. سپس `make build-app` را اجرا کنید.

طبق [مراحل ثبت ابزارهای کمکی و بسته‌بندی](docs/build-and-packaging.md#record-helper-inputs-and-package) منشأ همهٔ ابزارهای کمکی را ثبت کنید. در همان پوسته بستهٔ Debian را بسازید و نصب کنید.

```bash
make deb PACKAGE_WITH_UPDATER=1
make install
```

`make install` بستهٔ محلی Rosterloom و وابستگی‌هایش را با APT نصب می‌کند. برنامه از منوی دسکتاپ با نام **Rosterloom** یا با فرمان `rosterloom` اجرا می‌شود.

- **قابلیت‌ها و اصلاحات جدید Rosterloom.** برچسب نسخهٔ جدید را از [صفحهٔ انتشار در GitHub](https://github.com/ashokallu/rosterloom/releases) بگیرید، آن را بسازید و بستهٔ `.deb` حاصل را نصب کنید.
- **به‌روزرسانی زمان اجرای ChatGPT دسکتاپ.** به‌روزرسان اختیاری، نسخهٔ نصب‌شدهٔ Rosterloom را با زمان اجرای امضاشدهٔ جدید بازسازی می‌کند. سرویس در نصب تازه خاموش است. برای فعال‌سازی، فرمان `systemctl --user enable --now rosterloom-update-manager.service` را اجرا کنید. برای حذف به‌روزرسان از بسته، هنگام ساخت از `PACKAGE_WITH_UPDATER=0` استفاده کنید. [راهنمای به‌روزرسان به انگلیسی](docs/updater.md)

در حالت پیش‌فرض، ChatGPT رسمی و Rosterloom از پروفایل مشترک Codex استفاده می‌کنند. پیش از اجرا، ChatGPT رسمی و دیگر نمونه‌های دسکتاپ را که از این پروفایل استفاده می‌کنند ببندید.

## پیکربندی و مستندات

- [راهنمای گام‌به‌گام ساخت در Ubuntu 24.04 (انگلیسی)](docs/build-ubuntu-24.04.md)
- [نصب ابزارهای ACP و راه‌اندازی شورای پروژه با عامل کدنویسی (انگلیسی)](docs/agents/agent-led-acp-setup.md)
- [فضای دیسک و مصرف پردازنده هنگام ساخت (انگلیسی)](docs/build-ubuntu-24.04.md#build-storage-and-cpu-use)
- [حذف برنامه و پاک‌سازی داده‌های محلی (انگلیسی)](docs/uninstall.md)
- [مرور قابلیت‌های افزودهٔ Rosterloom (انگلیسی)](docs/feature-overview.md) · [PDF اصلی](https://drive.google.com/file/d/12Ts6Hza8m-fdKcZRn5_NVoEPlI7ZP6F6/view)
- [معماری (انگلیسی)](docs/architecture.md)
- [ساخت و بسته‌بندی](docs/build-and-packaging.md)
- [نصب بومی و انتخاب قابلیت‌ها](docs/native-setup.md)
- [راهنمای نصب عامل‌های ACP](docs/agents/acp-host-checklist-ubuntu-24.md)
- [چگونگی کار Rosterloom](docs/how-rosterloom-works.md)
- [مجوز](LICENSE)
