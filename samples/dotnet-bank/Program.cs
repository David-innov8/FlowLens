using DotnetBank;
using OpenTelemetry.Exporter;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddControllers();
builder.Services.AddMediatR(cfg => cfg.RegisterServicesFromAssemblyContaining<InMemoryAccountRepo>());
builder.Services.AddSingleton<IAccountRepo, InMemoryAccountRepo>();
builder.Services.AddSignalR();

// Sends traces to FlowLens ("FlowLens: Start Recording Requests").
builder.Services.AddOpenTelemetry()
    .ConfigureResource(r => r.AddService("dotnet-bank"))
    .WithTracing(t => t
        .AddSource(Tracing.Source.Name)
        .AddAspNetCoreInstrumentation()
        .AddOtlpExporter(o =>
        {
            o.Endpoint = new Uri("http://localhost:4318/v1/traces");
            o.Protocol = OtlpExportProtocol.HttpProtobuf;
        }));

var app = builder.Build();
app.MapControllers();
app.MapPost("/transfers/quick", TransferEndpoints.Quick);
app.MapGet("/health", () => "ok");
app.MapHub<TransfersHub>("/hubs/transfers");
app.Run();
