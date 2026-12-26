var api = app.MapGroup("/api");
api.MapGet("/items/mine", Mine);

[Route("api/[controller]/[action]")]
public class ItemsController
{
    [HttpGet]
    public IActionResult Mine() => Ok();
}
