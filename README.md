# SAPI5 Dublaj (YouTube + Udemy)

YouTube ve Udemy videolarının altyazısını hedef dile (varsayılan Türkçe) çevirip
bilgisayardaki ses motorlarıyla okuyan bir Chrome/Edge eklentisi. Video izlerken
özgün sesi kısar ve çeviriyi cümle cümle seslendirir.

## Özellikler

- **Sesler:** Tarayıcının sesleri (Edge'de "Online (Natural)" sesleri dahil) ve isteğe bağlı
  köprüyle Windows SAPI5 sesleri.
- **Konuşma hızı:** Seçilen hızda okunur. Çeviri videoya sığmazsa iki seçenek var:
  - videoyu geçici olarak yavaşlatmak (varsayılan),
  - konuşmayı belirlenen sınıra kadar hızlandırmak.
- **Ses gelene kadar bekletme:** Altyazı yüklenirken, çeviri beklenirken ya da ses
  başlamamışken video bekletilir; böylece sessiz geçen kısım olmaz.
- **Kaldığı yerden okuma:** Oynat'a basınca, ileri/geri sarınca ya da duraklatıp devam
  edince, içinde bulunulan cümlenin kalan kısmı hemen okunur.
- **Okuma süresi tahmini:** Seçili sesin okuma hızı ölçülerek öğrenilir. Ses hız
  ayarını uygulamıyorsa eklenti bunu fark edip uyarır.
- **Kısayol:** `Alt+Shift+D` dublajı açar/kapatır.

## Kurulum

1. Depoyu indirin (Code → Download ZIP) ve bir klasöre açın.
2. Tarayıcıda `chrome://extensions` (Edge'de `edge://extensions`) sayfasını açın,
   **Geliştirici modu**nu açın, **Paketlenmemiş öğe yükle** ile klasörü seçin.
3. *(İsteğe bağlı, Windows SAPI5 sesleri için)* `native\kur.bat` dosyasını çalıştırın.
   Köprü (`sapi5host.exe`) kaynak koddan .NET Framework 4 derleyicisiyle derlenir ve
   yalnızca geçerli kullanıcı için Chrome ve Edge'e tanıtılır; yönetici izni gerekmez.
   Kaldırmak için: `powershell -ExecutionPolicy Bypass -File native\kur.ps1 -Kaldir`
4. Eklentiyi yeniden yükleyin; ses listesinde "Windows SAPI5" grubu görünür.

## Kullanım

Eklenti simgesine tıklayarak açılan pencereden:

- dublajı açıp kapatabilir, hedef dili ve sesi seçebilirsiniz,
- konuşma hızını, geride kalınca ne yapılacağını, ses düzeyini ve özgün sesin ne kadar
  kısılacağını ayarlayabilirsiniz,
- "Sesi dene" ile seçili sesi ve hızı sınayabilirsiniz (deneme süresi gösterilir).

Pencerede o anki konuşma ve video hızı da görünür.

## Sınırlar

- Yalnızca altyazısı olan videolarda çalışır (YouTube'da otomatik altyazı da olur).
- Çeviri Google Translate ile yapılır, sonuç makine çevirisidir.
- Video, oynatıcının hız değiştirmeye izin vermesi durumunda yavaşlatılıp bekletilebilir;
  izin vermiyorsa eklenti bunu bildirir ve konuşmayı hızlandırmaya geçer.
- Udemy ya da YouTube sayfa yapısını değiştirirse güncelleme gerekebilir.
- Udemy derslerinde yalnızca sizin hesabınızla erişebildiğiniz altyazılar kullanılır;
  kişisel kullanım içindir.

## Dosyalar

| Dosya | Görevi |
|---|---|
| `manifest.json` | Eklenti tanımı (Manifest V3) |
| `content.js` | Altyazıyı alır, çeviriyi yönetir, sesi ve video hızını eşzamanlar |
| `inject.js` | YouTube oynatıcısının altyazı isteklerini izler |
| `background.js` | Sesleri listeler, konuşmayı başlatır, çeviri isteklerini yapar |
| `popup.html/js/css` | Ayarlar penceresi |
| `native/` | Windows SAPI5 köprüsü (C# kaynak kodu ve kurulum betiği) |
