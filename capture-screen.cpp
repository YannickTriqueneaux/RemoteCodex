#define NOMINMAX
#include <windows.h>
#include <d3d11.h>
#include <objidl.h>
#include <gdiplus.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <fcntl.h>
#include <io.h>
#include <memory>
#include <stdexcept>
#include <thread>
#include <vector>

using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace winrt::Windows::Graphics::DirectX::Direct3D11;
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;

namespace {
constexpr GUID jpegEncoder{0x557cf401, 0x1a04, 0x11d3, {0x9a, 0x73, 0x00, 0x00, 0xf8, 0x1e, 0xf3, 0x2e}};
constexpr auto pixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;

class GdiSession {
public:
    GdiSession() {
        Gdiplus::GdiplusStartupInput settings;
        if (Gdiplus::GdiplusStartup(&token_, &settings, nullptr) != Gdiplus::Ok) {
            throw std::runtime_error("JPEG encoder unavailable");
        }
    }
    ~GdiSession() { Gdiplus::GdiplusShutdown(token_); }
private:
    ULONG_PTR token_{};
};

struct UnmapFrame {
    ID3D11DeviceContext* context;
    ID3D11Texture2D* texture;
    ~UnmapFrame() { context->Unmap(texture, 0); }
};

class JpegEncoder {
public:
    JpegEncoder() {
        winrt::check_hresult(CreateStreamOnHGlobal(nullptr, TRUE, stream_.put()));
        options_.Count = 1;
        options_.Parameter[0] = {Gdiplus::EncoderQuality, 1, Gdiplus::EncoderParameterValueTypeLong, &quality_};
    }

    std::vector<unsigned char> encode(D3D11_MAPPED_SUBRESOURCE mapping, int width, int height) {
        Gdiplus::Bitmap source(width, height, static_cast<int>(mapping.RowPitch),
            PixelFormat32bppRGB, static_cast<BYTE*>(mapping.pData));
        const double scale = std::min({1.0, 1920.0 / width, 1080.0 / height});
        Gdiplus::Bitmap* image = &source;
        std::unique_ptr<Gdiplus::Bitmap> scaled;
        if (scale < 1) {
            const int w = std::max(1, static_cast<int>(width * scale));
            const int h = std::max(1, static_cast<int>(height * scale));
            scaled = std::make_unique<Gdiplus::Bitmap>(w, h, PixelFormat24bppRGB);
            Gdiplus::Graphics canvas(scaled.get());
            canvas.SetInterpolationMode(Gdiplus::InterpolationModeBilinear);
            if (canvas.DrawImage(&source, 0, 0, w, h) != Gdiplus::Ok) throw std::runtime_error("Frame resize failed");
            image = scaled.get();
        }
        winrt::check_hresult(stream_->SetSize(ULARGE_INTEGER{}));
        winrt::check_hresult(stream_->Seek(LARGE_INTEGER{}, STREAM_SEEK_SET, nullptr));
        if (image->Save(stream_.get(), &jpegEncoder, &options_) != Gdiplus::Ok) throw std::runtime_error("JPEG encoding failed");
        STATSTG info{};
        winrt::check_hresult(stream_->Stat(&info, STATFLAG_NONAME));
        if (info.cbSize.QuadPart > 4 * 1024 * 1024) throw std::runtime_error("JPEG frame too large");
        std::vector<unsigned char> bytes(static_cast<size_t>(info.cbSize.QuadPart));
        winrt::check_hresult(stream_->Seek(LARGE_INTEGER{}, STREAM_SEEK_SET, nullptr));
        ULONG read{};
        winrt::check_hresult(stream_->Read(bytes.data(), static_cast<ULONG>(bytes.size()), &read));
        if (read != bytes.size()) throw std::runtime_error("Incomplete JPEG");
        return bytes;
    }

private:
    winrt::com_ptr<IStream> stream_;
    ULONG quality_ = 80;
    Gdiplus::EncoderParameters options_{};
};

bool writeFrame(std::vector<unsigned char> const& jpeg) {
    const auto length = static_cast<uint32_t>(jpeg.size());
    return std::fwrite(&length, sizeof(length), 1, stdout) == 1 &&
        std::fwrite(jpeg.data(), 1, jpeg.size(), stdout) == jpeg.size() && std::fflush(stdout) == 0;
}

void capture() {
    if (!GraphicsCaptureSession::IsSupported()) throw std::runtime_error("Windows Graphics Capture unavailable");
    auto interop = winrt::get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
    GraphicsCaptureItem item{nullptr};
    auto monitor = MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
    winrt::check_hresult(interop->CreateForMonitor(monitor, winrt::guid_of<IGraphicsCaptureItem>(), winrt::put_abi(item)));

    winrt::com_ptr<ID3D11Device> d3d;
    winrt::com_ptr<ID3D11DeviceContext> context;
    auto result = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        nullptr, 0, D3D11_SDK_VERSION, d3d.put(), nullptr, context.put());
    if (FAILED(result)) winrt::check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr,
        D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, d3d.put(), nullptr, context.put()));
    winrt::com_ptr<::IInspectable> deviceInterface;
    winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(d3d.as<IDXGIDevice>().get(), deviceInterface.put()));
    auto device = deviceInterface.as<IDirect3DDevice>();
    auto size = item.Size();
    auto pool = Direct3D11CaptureFramePool::CreateFreeThreaded(device, pixelFormat, 2, size);
    auto session = pool.CreateCaptureSession(item);
    std::atomic_bool closed = false;
    auto closedEvent = item.Closed(winrt::auto_revoke, [&](auto const&, auto const&) { closed = true; });
    session.StartCapture();

    GdiSession gdi;
    JpegEncoder encode;
    winrt::com_ptr<ID3D11Texture2D> staging;
    Direct3D11CaptureFrame pending{nullptr};
    std::vector<unsigned char> lastFrame;
    auto lastSent = Clock::now();
    auto nextFrame = lastSent;
    while (!closed) {
        if (auto frame = pool.TryGetNextFrame()) {
            const auto updated = frame.ContentSize();
            if (updated.Width > 0 && updated.Height > 0) {
                if (updated.Width != size.Width || updated.Height != size.Height) {
                    size = updated;
                    pending = nullptr;
                    frame.Close();
                    staging = nullptr;
                    pool.Recreate(device, pixelFormat, 2, size);
                } else pending = std::move(frame);
            }
        }
        const auto now = Clock::now();
        if (pending && now >= nextFrame) {
            auto access = pending.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
            winrt::com_ptr<ID3D11Texture2D> texture;
            winrt::check_hresult(access->GetInterface(__uuidof(ID3D11Texture2D), texture.put_void()));
            if (!staging) {
                D3D11_TEXTURE2D_DESC info{};
                texture->GetDesc(&info);
                info.Usage = D3D11_USAGE_STAGING;
                info.BindFlags = 0;
                info.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
                info.MiscFlags = 0;
                winrt::check_hresult(d3d->CreateTexture2D(&info, nullptr, staging.put()));
            }
            context->CopyResource(staging.get(), texture.get());
            D3D11_MAPPED_SUBRESOURCE mapping{};
            winrt::check_hresult(context->Map(staging.get(), 0, D3D11_MAP_READ, 0, &mapping));
            {
                UnmapFrame guard{context.get(), staging.get()};
                lastFrame = encode.encode(mapping, size.Width, size.Height);
            }
            pending = nullptr;
            if (!writeFrame(lastFrame)) return;
            lastSent = Clock::now();
            nextFrame = now + 100ms;
        } else if (now - lastSent >= 2s && !lastFrame.empty()) {
            if (!writeFrame(lastFrame)) return;
            lastSent = now;
        } else if (now - lastSent >= 8s) {
            throw std::runtime_error("Windows did not provide a desktop frame");
        }
        std::this_thread::sleep_for(10ms);
    }
}
}

int main() {
    _setmode(_fileno(stdout), _O_BINARY);
    winrt::init_apartment();
    try { capture(); }
    catch (winrt::hresult_error const& error) {
        std::fprintf(stderr, "Windows Graphics Capture HRESULT 0x%08lx\n", static_cast<unsigned long>(error.code()));
        return 1;
    }
    catch (std::exception const& error) {
        std::fprintf(stderr, "%s\n", error.what());
        return 1;
    }
    return 0;
}
